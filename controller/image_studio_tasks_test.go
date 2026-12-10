package controller

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/service"
	"github.com/gin-gonic/gin"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestImageTaskHTTPDisconnectedSubmitCanBeReceivedWithoutAnotherGeneration(t *testing.T) {
	store, err := service.OpenImageTaskStore(filepath.Join(t.TempDir(), "tasks"))
	require.NoError(t, err)
	previous := service.ImageTasks
	service.ImageTasks = store
	t.Cleanup(func() { require.NoError(t, store.Close(context.Background())); service.ImageTasks = previous })
	engine := gin.New()
	engine.Use(func(c *gin.Context) { c.Set("id", 17) })
	started, release := make(chan struct{}), make(chan struct{})
	calls := 0
	engine.POST("/pg/images/generations", RequireImageStudioTask(), func(c *gin.Context) {
		calls++
		close(started)
		<-release
		assert.NoError(t, c.Request.Context().Err())
		assert.Equal(t, "fixture-access", c.GetHeader("Authorization"))
		data := []byte(`{"data":[{"b64_json":"image-bytes"}],"revised_prompt":"must-not-persist"}`)
		err := service.PersistImageTaskResult(c.Request.Context(), data)
		require.NoError(t, err)
		c.Data(http.StatusOK, gin.MIMEJSON, data)
	})
	engine.POST("/pg/image-tasks/generations", SubmitImageStudioTask(engine, false))
	engine.GET("/pg/image-tasks/:id/result", GetImageStudioTaskResult)
	engine.PUT("/pg/image-tasks/:id/receipt", AcknowledgeImageStudioTask)
	id := fmt.Sprintf("%013d-00000000-0000-4000-8000-000000000001", time.Now().UnixMilli())
	device := "00000000-0000-4000-8000-000000000009"
	stale := httptest.NewRequest(http.MethodPost, "/pg/images/generations", strings.NewReader(`{"prompt":"fixture","aspect":"square"}`))
	stale.Header.Set("X-Image-Task-Id", id)
	staleResponse := httptest.NewRecorder()
	engine.ServeHTTP(staleResponse, stale)
	assert.Equal(t, http.StatusConflict, staleResponse.Code)
	assert.Zero(t, calls, "an old browser must be rejected before any billable call")
	request := httptest.NewRequest(http.MethodPost, "/pg/image-tasks/generations", strings.NewReader(`{"prompt":"fixture","aspect":"square"}`))
	request.Header.Set("Authorization", "fixture-access")
	request.Header.Set("X-Image-Studio-Device", device)
	request.Header.Set("X-Image-Task-Id", id)
	request.Header.Set("Content-Type", gin.MIMEJSON)
	parent, cancel := context.WithCancel(request.Context())
	response := httptest.NewRecorder()
	engine.ServeHTTP(response, request.WithContext(parent))
	require.Equal(t, http.StatusAccepted, response.Code)
	assert.NotContains(t, response.Body.String(), "actor_id")
	assert.NotContains(t, response.Body.String(), "device_hash")
	<-started
	cancel()
	close(release)
	require.NoError(t, store.Close(context.Background()))
	for i := 0; i < 2; i++ {
		get := httptest.NewRequest(http.MethodGet, "/pg/image-tasks/"+id+"/result", nil)
		get.Header.Set("X-Image-Studio-Device", device)
		result := httptest.NewRecorder()
		engine.ServeHTTP(result, get)
		require.Equal(t, http.StatusOK, result.Code)
		assert.JSONEq(t, `{"data":[{"b64_json":"image-bytes"}]}`, result.Body.String())
		assert.Contains(t, result.Header().Get("Cache-Control"), "no-store")
	}
	assert.Equal(t, 1, calls)
	receipt := httptest.NewRequest(http.MethodPut, "/pg/image-tasks/"+id+"/receipt", strings.NewReader(`{}`))
	receipt.Header.Set("X-Image-Studio-Device", device)
	ack := httptest.NewRecorder()
	engine.ServeHTTP(ack, receipt)
	assert.Equal(t, http.StatusNoContent, ack.Code)
	metadata, err := store.Get(17, device, id)
	require.NoError(t, err)
	assert.Equal(t, "received", metadata.State)
	assert.False(t, metadata.HasResult)
	_, err = common.Marshal(metadata)
	require.NoError(t, err)
}
