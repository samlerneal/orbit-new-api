package controller

import (
	"bytes"
	"context"
	"encoding/base64"
	"fmt"
	"image"
	"image/png"
	"io"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/constant"
	"github.com/QuantumNous/new-api/dto"
	"github.com/QuantumNous/new-api/middleware"
	"github.com/QuantumNous/new-api/model"
	"github.com/QuantumNous/new-api/service"
	"github.com/QuantumNous/new-api/setting/ratio_setting"
	"github.com/bytedance/gopkg/util/gopool"
	"github.com/gin-gonic/gin"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"github.com/tidwall/gjson"
)

func TestImageStudioRelaySendsRetryableUpstreamFailureOnlyOnce(t *testing.T) {
	db := setupModelListControllerTestDB(t)
	require.NoError(t, db.AutoMigrate(&model.Log{}, &model.UserSubscription{}, &model.BonusBalance{}))
	service.InitHttpClient()

	originalRetryTimes := common.RetryTimes
	originalMemoryCacheEnabled := common.MemoryCacheEnabled
	originalErrorLogEnabled := constant.ErrorLogEnabled
	originalRatios := ratio_setting.GetModelRatioCopy()
	t.Cleanup(func() {
		common.RetryTimes = originalRetryTimes
		common.MemoryCacheEnabled = originalMemoryCacheEnabled
		constant.ErrorLogEnabled = originalErrorLogEnabled
		ratioData, err := common.Marshal(originalRatios)
		require.NoError(t, err)
		require.NoError(t, ratio_setting.UpdateModelRatioByJSONString(string(ratioData)))
	})
	common.RetryTimes = 2
	common.MemoryCacheEnabled = false
	constant.ErrorLogEnabled = false
	t.Cleanup(func() {
		require.Eventually(t, func() bool { return gopool.WorkerCount() == 0 }, 3*time.Second, time.Millisecond)
	})
	ratios := ratio_setting.GetModelRatioCopy()
	ratios["gpt-image-2"] = 0
	ratioData, err := common.Marshal(ratios)
	require.NoError(t, err)
	require.NoError(t, ratio_setting.UpdateModelRatioByJSONString(string(ratioData)))

	upstreamRequests := 0
	server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		upstreamRequests++
		body, readErr := io.ReadAll(request.Body)
		require.NoError(t, readErr)
		var upstream dto.ImageRequest
		require.NoError(t, common.Unmarshal(body, &upstream))
		require.Contains(t, upstream.Prompt, "\n场景内容：safe prompt\n")
		upstream.Prompt = "safe prompt"
		body, readErr = common.Marshal(upstream)
		require.NoError(t, readErr)
		require.JSONEq(t, `{"model":"gpt-image-2","prompt":"safe prompt","n":1,"size":"1024x1024","quality":"low","response_format":"b64_json","background":"opaque","output_format":"png","stream":false}`, string(body))
		writer.Header().Set("Content-Encoding", "gzip")
		writer.Header().Set("Content-Length", "999")
		writer.Header().Set("Retry-After", "60")
		writer.Header().Set("X-Upstream-Trace", "upstream-trace")
		writer.WriteHeader(http.StatusTooManyRequests)
		_, _ = writer.Write([]byte(`{"error":{"message":"upstream detail must not escape","type":"rate_limit"}}`))
	}))
	defer server.Close()

	insertModelListUser(t, db, 945, "image-studio-relay", "default")
	require.NoError(t, db.Model(&model.User{}).Where("id = ?", 945).Update("quota", 1).Error)
	autoBan := 0
	baseURL := server.URL
	channel := &model.Channel{
		Type:    constant.ChannelTypeOpenAI,
		Name:    "image-studio-fake",
		Key:     "test-key",
		BaseURL: &baseURL,
		Models:  "gpt-image-2",
		Group:   "default",
		Status:  common.ChannelStatusEnabled,
		AutoBan: &autoBan,
	}
	require.NoError(t, db.Create(channel).Error)
	require.NoError(t, db.Create(&model.Ability{Group: "default", Model: "gpt-image-2", ChannelId: channel.Id, Enabled: true}).Error)

	var usedChannels []string
	engine := gin.New()
	engine.POST("/pg/images/generations", func(context *gin.Context) {
		context.Set("id", 945)
		context.Writer.Header().Set("X-Content-Type-Options", "nosniff")
		common.SetContextKey(context, constant.ContextKeyTokenGroup, "default")
		common.SetContextKey(context, constant.ContextKeyUsingGroup, "default")
	}, ImageStudioErrorProjection(), middleware.Distribute(), ImageStudio, func(context *gin.Context) {
		usedChannels = context.GetStringSlice("use_channel")
	})
	recorder := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodPost, "/pg/images/generations", bytes.NewBufferString(`{"prompt":"safe prompt","aspect":"square"}`))
	request.Header.Set("Content-Type", gin.MIMEJSON)
	engine.ServeHTTP(recorder, request)

	require.Equal(t, []string{"1"}, usedChannels)
	require.Equal(t, 1, upstreamRequests)
	require.Equal(t, http.StatusTooManyRequests, recorder.Code)
	require.Equal(t, gin.MIMEJSON, recorder.Header().Get("Content-Type"))
	require.Empty(t, recorder.Header().Get("Content-Encoding"))
	require.Empty(t, recorder.Header().Get("Content-Length"))
	require.Empty(t, recorder.Header().Get("Retry-After"))
	require.Empty(t, recorder.Header().Get("X-Upstream-Trace"))
	require.Equal(t, "nosniff", recorder.Header().Get("X-Content-Type-Options"))
	for _, forbidden := range []string{"safe prompt", "test-key", "upstream detail must not escape", server.URL} {
		require.NotContains(t, recorder.Body.String(), forbidden)
	}

	invalidRecorder := httptest.NewRecorder()
	invalidRequest := httptest.NewRequest(http.MethodPost, "/pg/images/generations", bytes.NewBufferString(`{"prompt":"safe prompt","model":"untrusted"}`))
	invalidRequest.Header.Set("Content-Type", gin.MIMEJSON)
	engine.ServeHTTP(invalidRecorder, invalidRequest)
	require.Equal(t, http.StatusBadRequest, invalidRecorder.Code)
	require.Equal(t, 1, upstreamRequests)
	for _, forbidden := range []string{"safe prompt", "untrusted", "test-key", server.URL} {
		require.NotContains(t, invalidRecorder.Body.String(), forbidden)
	}
}

func TestImageStudioProMappedRelaySettlesOnceOrRefundsWithoutRetry(t *testing.T) {
	for _, tc := range []struct {
		name, aspect, size    string
		width, height, status int
		edit                  bool
	}{
		{"downsampled square", "square", "1024x1024", 1254, 1254, http.StatusOK, false},
		{"exact square", "square", "1024x1024", 1024, 1024, http.StatusOK, false},
		{"non-square rejected", "square", "1024x1024", 1536, 1024, http.StatusInternalServerError, false},
		{"exact landscape", "landscape", "1536x1024", 1536, 1024, http.StatusOK, false},
		{"exact portrait", "portrait", "1024x1536", 1024, 1536, http.StatusOK, false},
		{"edit square", "square", "1024x1024", 1254, 1254, http.StatusOK, true},
		{"edit landscape", "landscape", "1536x1024", 1536, 1024, http.StatusOK, true},
		{"edit portrait", "portrait", "1024x1536", 1024, 1536, http.StatusOK, true},
		{"edit mismatched dimensions", "square", "1024x1024", 1536, 1024, http.StatusInternalServerError, true},
		{"spool durable result", "square", "1024x1024", 1024, 1024, http.StatusOK, false},
		{"spool write failure", "square", "1024x1024", 1024, 1024, http.StatusServiceUnavailable, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			db := setupModelListControllerTestDB(t)
			require.NoError(t, db.AutoMigrate(&model.Log{}, &model.UserSubscription{}, &model.BonusBalance{}, &model.WalletConsumeRecord{}))
			service.InitHttpClient()
			oldRetry, oldMemory, oldBatch, oldLog, oldErrorLog, oldQuota := common.RetryTimes, common.MemoryCacheEnabled, common.BatchUpdateEnabled, common.LogConsumeEnabled, constant.ErrorLogEnabled, common.QuotaPerUnit
			oldPrices, err := common.Marshal(ratio_setting.GetModelPriceCopy())
			require.NoError(t, err)
			oldGroups, err := common.Marshal(ratio_setting.GetGroupRatioCopy())
			require.NoError(t, err)
			t.Cleanup(func() {
				common.RetryTimes, common.MemoryCacheEnabled, common.BatchUpdateEnabled, common.LogConsumeEnabled, constant.ErrorLogEnabled, common.QuotaPerUnit = oldRetry, oldMemory, oldBatch, oldLog, oldErrorLog, oldQuota
				require.NoError(t, ratio_setting.UpdateModelPriceByJSONString(string(oldPrices)))
				require.NoError(t, ratio_setting.UpdateGroupRatioByJSONString(string(oldGroups)))
			})
			common.RetryTimes, common.MemoryCacheEnabled, common.BatchUpdateEnabled, common.LogConsumeEnabled, constant.ErrorLogEnabled, common.QuotaPerUnit = 2, false, false, true, false, 500000
			// A committed refund can precede the worker's cache update. Drain the
			// worker before restoring globals or replacing the next test database.
			t.Cleanup(func() {
				require.Eventually(t, func() bool { return gopool.WorkerCount() == 0 }, 3*time.Second, time.Millisecond)
			})
			require.NoError(t, ratio_setting.UpdateModelPriceByJSONString(`{"gpt-image-2":0.01}`))
			require.NoError(t, ratio_setting.UpdateGroupRatioByJSONString(`{"default":1}`))

			const userID = 947
			const initialQuota, imageCharge = 20000, 5000
			insertModelListUser(t, db, userID, "square-billing", "default")
			require.NoError(t, db.Model(&model.User{}).Where("id = ?", userID).Updates(map[string]any{"quota": initialQuota, "used_quota": 0, "request_count": 0, "setting": `{"billing_preference":"wallet_only"}`}).Error)
			var encoded bytes.Buffer
			require.NoError(t, png.Encode(&encoded, image.NewNRGBA(image.Rect(0, 0, tc.width, tc.height))))
			var extraReference bytes.Buffer
			require.NoError(t, png.Encode(&extraReference, image.NewNRGBA(image.Rect(0, 0, 32, 48))))
			response := fmt.Sprintf(`{"size":"%dx%d","data":[{"b64_json":"%s"}],"usage":{"input_tokens":3,"output_tokens":4,"total_tokens":7}}`, tc.width, tc.height, base64.StdEncoding.EncodeToString(encoded.Bytes()))
			var sends atomic.Int32
			path := "/pg/images/generations"
			if tc.edit {
				path = "/pg/images/edits"
			}
			server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
				sends.Add(1)
				if tc.edit {
					assert.Equal(t, "/v1/images/edits", request.URL.Path)
					if assert.NoError(t, request.ParseMultipartForm(1024*1024)) {
						defer request.MultipartForm.RemoveAll()
						assert.Equal(t, "orbit-image-pro/gpt-image-2", request.PostForm.Get("model"))
						assert.Equal(t, tc.size, request.PostForm.Get("size"))
						assert.Equal(t, "1", request.PostForm.Get("n"))
						assert.Equal(t, "low", request.PostForm.Get("quality"))
						if assert.Len(t, request.MultipartForm.File["image[]"], 2) {
							for index, header := range request.MultipartForm.File["image[]"] {
								file, err := header.Open()
								if !assert.NoError(t, err) {
									continue
								}
								actual, err := io.ReadAll(file)
								assert.NoError(t, err)
								assert.NoError(t, file.Close())
								assert.Equal(t, [][]byte{encoded.Bytes(), extraReference.Bytes()}[index], actual)
							}
						}
					}
				} else {
					assert.Equal(t, "/v1/images/generations", request.URL.Path)
					var body dto.ImageRequest
					if assert.NoError(t, common.DecodeJson(request.Body, &body)) {
						assert.Equal(t, "orbit-image-pro/gpt-image-2", body.Model)
						assert.Equal(t, tc.size, body.Size)
						assert.Equal(t, "low", body.Quality)
						assert.Equal(t, common.GetPointer(uint(1)), body.N)
						assert.Contains(t, body.Prompt, "\n场景内容：safe scene\n")
					}
				}
				// Prove that the wallet was pre-debited before the upstream response.
				var user model.User
				if assert.NoError(t, db.First(&user, userID).Error) {
					assert.Equal(t, initialQuota-imageCharge, user.Quota)
				}
				writer.Header().Set("Content-Type", "application/json")
				_, _ = io.WriteString(writer, response)
			}))
			defer server.Close()
			baseURL, autoBan := server.URL, 0
			channel := &model.Channel{Type: constant.ChannelTypeOpenAI, Name: "square-local", Key: "test-key", BaseURL: &baseURL, Models: "gpt-image-2", Group: "default", Status: common.ChannelStatusEnabled, AutoBan: &autoBan}
			channel.ModelMapping = common.GetPointer(`{"gpt-image-2":"orbit-image-pro/gpt-image-2"}`)
			require.NoError(t, db.Create(channel).Error)
			require.NoError(t, db.Create(&model.Ability{Group: "default", Model: "gpt-image-2", ChannelId: channel.Id, Enabled: true}).Error)
			engine := gin.New()
			engine.POST(path, func(c *gin.Context) {
				c.Set("id", userID)
				c.Set(common.RequestIdKey, "square-"+tc.name)
				common.SetContextKey(c, constant.ContextKeyTokenGroup, "default")
				common.SetContextKey(c, constant.ContextKeyUsingGroup, "default")
			}, ImageStudioErrorProjection(), middleware.Distribute(), ImageStudio)
			request := httptest.NewRequest(http.MethodPost, "/pg/images/generations", bytes.NewBufferString(fmt.Sprintf(`{"prompt":"safe scene","aspect":"%s"}`, tc.aspect)))
			request.Header.Set("Content-Type", gin.MIMEJSON)
			if tc.edit {
				request = studioEditTestRequest(t, tc.aspect, encoded.Bytes(), extraReference.Bytes())
			}
			recorder := httptest.NewRecorder()
			if strings.HasPrefix(tc.name, "spool ") {
				directory := filepath.Join(t.TempDir(), "tasks")
				store, err := service.OpenImageTaskStore(directory)
				require.NoError(t, err)
				t.Cleanup(func() { require.NoError(t, store.Close(context.Background())) })
				id := fmt.Sprintf("%013d-00000000-0000-4000-8000-000000000001", time.Now().UnixMilli())
				if tc.name == "spool write failure" {
					// A directory at the result path deterministically prevents the
					// atomic result rename, without replacing billing or relay code.
					require.NoError(t, os.Mkdir(filepath.Join(directory, id+".image"), 0700))
				}
				_, err = store.Start(request.Context(), userID, "fixture-browser", id, "fixture-input", func(ctx context.Context) error {
					engine.ServeHTTP(recorder, request.WithContext(ctx))
					if recorder.Code != http.StatusOK {
						return fmt.Errorf("relay failed: %d", recorder.Code)
					}
					return nil
				})
				require.NoError(t, err)
				require.NoError(t, store.Close(context.Background()))
				if tc.status == http.StatusOK {
					for i := 0; i < 2; i++ {
						result, err := store.Result(userID, "fixture-browser", id)
						require.NoError(t, err)
						assert.Equal(t, gjson.GetBytes(recorder.Body.Bytes(), "data.0.b64_json").String(), gjson.GetBytes(result, "data.0.b64_json").String())
					}
					require.NoError(t, store.Acknowledge(userID, "fixture-browser", id))
				}
			} else {
				engine.ServeHTTP(recorder, request)
			}
			require.Equal(t, tc.status, recorder.Code, recorder.Body.String())
			assert.Equal(t, int32(1), sends.Load())

			wantQuota, wantUsed, wantCount, wantWalletStatus := initialQuota-imageCharge, imageCharge, 1, model.WalletConsumeStatusConsumed
			if tc.status != http.StatusOK {
				wantQuota, wantUsed, wantCount, wantWalletStatus = initialQuota, 0, 0, model.WalletConsumeStatusRefunded
				assert.Equal(t, "IMAGE_STUDIO_GENERATION_FAILED", gjson.GetBytes(recorder.Body.Bytes(), "error.code").String())
			} else {
				imageBytes, err := base64.StdEncoding.DecodeString(gjson.GetBytes(recorder.Body.Bytes(), "data.0.b64_json").String())
				require.NoError(t, err)
				decoded, err := png.Decode(bytes.NewReader(imageBytes))
				require.NoError(t, err)
				width, height := tc.width, tc.height
				if tc.aspect == "square" {
					width, height = 1024, 1024
				}
				assert.Equal(t, image.Rect(0, 0, width, height), decoded.Bounds())
				assert.Equal(t, tc.size, gjson.GetBytes(recorder.Body.Bytes(), "size").String())
			}
			// Refund uses the existing asynchronous billing worker; wait for its committed state.
			require.EventuallyWithT(t, func(collect *assert.CollectT) {
				var user model.User
				if assert.NoError(collect, db.First(&user, userID).Error) {
					assert.Equal(collect, wantQuota, user.Quota)
					assert.Equal(collect, wantUsed, user.UsedQuota)
					assert.Equal(collect, wantCount, user.RequestCount)
				}
				var records []model.WalletConsumeRecord
				if assert.NoError(collect, db.Where("user_id = ?", userID).Find(&records).Error) && assert.Len(collect, records, 1) {
					assert.Equal(collect, wantWalletStatus, records[0].Status)
				}
			}, 3*time.Second, 10*time.Millisecond)
			var logs []model.Log
			require.NoError(t, db.Where("user_id = ? AND type = ?", userID, model.LogTypeConsume).Find(&logs).Error)
			require.Len(t, logs, wantCount)
			if len(logs) == 1 {
				assert.Equal(t, imageCharge, logs[0].Quota)
				assert.Equal(t, 3, logs[0].PromptTokens)
				assert.Equal(t, 4, logs[0].CompletionTokens)
			}
		})
	}
}

func studioEditTestRequest(t *testing.T, aspect string, references ...[]byte) *http.Request {
	t.Helper()
	var body bytes.Buffer
	writer := multipart.NewWriter(&body)
	require.NoError(t, writer.WriteField("prompt", "safe scene"))
	require.NoError(t, writer.WriteField("aspect", aspect))
	for _, reference := range references {
		part, err := writer.CreateFormFile("image", "reference.png")
		require.NoError(t, err)
		_, err = part.Write(reference)
		require.NoError(t, err)
	}
	require.NoError(t, writer.Close())
	request := httptest.NewRequest(http.MethodPost, "/pg/images/edits", &body)
	request.Header.Set("Content-Type", writer.FormDataContentType())
	return request
}
