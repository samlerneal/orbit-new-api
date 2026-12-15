package controller

import (
	"bytes"
	"context"
	"encoding/base64"
	"fmt"
	"image"
	"image/png"
	"io"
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
	"github.com/QuantumNous/new-api/model"
	"github.com/QuantumNous/new-api/relay/channel/openai"
	relaycommon "github.com/QuantumNous/new-api/relay/common"
	"github.com/QuantumNous/new-api/service"
	"github.com/QuantumNous/new-api/types"
	"github.com/gin-gonic/gin"
	"github.com/glebarez/sqlite"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"gorm.io/gorm"
)

type imageTaskHTTPFixture struct {
	engine    *gin.Engine
	store     *service.ImageTaskStore
	directory string
	calls     atomic.Int32
	started   chan struct{}
	release   chan struct{}
	cancelled chan struct{}
}

// Uses the real task HTTP handlers, quota calculation, image adaptor validation,
// durable wallet/key transactions and an independent log DB. Only upstream and
// the already-authenticated actor/payer context are test fixtures.
func newImageTaskHTTPFixture(t *testing.T, foreignKey bool) *imageTaskHTTPFixture {
	t.Helper()
	previousDB, previousLog, previousStore, previousRedis := model.DB, model.LOG_DB, service.ImageTasks, common.RedisEnabled
	common.RedisEnabled = false
	if service.GetHttpClient() == nil {
		service.InitHttpClient()
	}
	dir := t.TempDir()
	db, err := gorm.Open(sqlite.Open(filepath.Join(dir, "funds.db")), &gorm.Config{})
	require.NoError(t, err)
	logs, err := gorm.Open(sqlite.Open(filepath.Join(dir, "logs.db")), &gorm.Config{})
	require.NoError(t, err)
	model.DB, model.LOG_DB = db, logs
	sqlDB, err := db.DB()
	require.NoError(t, err)
	sqlDB.SetMaxOpenConns(1)
	require.NoError(t, db.AutoMigrate(&model.ImageTaskBilling{}, &model.User{}, &model.Token{}, &model.Channel{}, &model.BonusBalance{}, &model.UserSubscription{}, &model.SubscriptionPlan{}, &model.QuotaData{}))
	require.NoError(t, logs.AutoMigrate(&model.Log{}, &model.ImageTaskLogReceipt{}))
	for _, user := range []model.User{{Id: 17, Username: "actor", AffCode: "actor", Quota: 10000}, {Id: 18, Username: "payer", AffCode: "payer", Quota: 10000}} {
		require.NoError(t, db.Session(&gorm.Session{SkipHooks: true}).Create(&user).Error)
	}
	require.NoError(t, db.Create(&model.Token{Id: 3, UserId: 18, Key: "fixture-secret", ExpiredTime: -1, RemainQuota: 10000, Status: common.TokenStatusEnabled}).Error)
	require.NoError(t, db.Create(&model.Channel{Id: 7, Name: "fixture"}).Error)
	f := &imageTaskHTTPFixture{directory: filepath.Join(dir, "spool"), started: make(chan struct{}), release: make(chan struct{}), cancelled: make(chan struct{})}
	f.store, err = service.OpenImageTaskStore(f.directory)
	require.NoError(t, err)
	service.ImageTasks = f.store
	var pngBytes bytes.Buffer
	require.NoError(t, png.Encode(&pngBytes, image.NewRGBA(image.Rect(0, 0, 1024, 1024))))
	response, err := common.Marshal(map[string]interface{}{"data": []map[string]string{{"b64_json": base64.StdEncoding.EncodeToString(pngBytes.Bytes())}}, "usage": map[string]int{"input_tokens": 1, "output_tokens": 1}, "revised_prompt": "do-not-persist"})
	require.NoError(t, err)
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.Copy(io.Discard, r.Body)
		f.calls.Add(1)
		close(f.started)
		select {
		case <-f.release:
			w.Header().Set("Content-Type", gin.MIMEJSON)
			_, _ = w.Write(response)
		case <-r.Context().Done():
			close(f.cancelled)
		}
	}))
	t.Cleanup(func() {
		select {
		case <-f.release:
		default:
			close(f.release)
		}
		require.NoError(t, f.store.Close(context.Background()))
		upstream.Close()
		_ = sqlDB.Close()
		sqlLog, _ := logs.DB()
		_ = sqlLog.Close()
		model.DB, model.LOG_DB, service.ImageTasks, common.RedisEnabled = previousDB, previousLog, previousStore, previousRedis
	})
	f.engine = gin.New()
	f.engine.Use(func(c *gin.Context) { c.Set("id", 17); c.Set("username", "actor") })
	f.engine.POST("/pg/images/generations", RequireImageStudioTask(), func(c *gin.Context) {
		payer, tokenID := 17, 0
		if foreignKey {
			payer, tokenID = 18, 3
		}
		info := &relaycommon.RelayInfo{UserId: payer, TokenId: tokenID, TokenKey: "fixture-secret", IsPlayground: !foreignKey, RequestId: c.GetHeader("X-Image-Task-Id"), OriginModelName: "gpt-image-2", StartTime: time.Now(), UserSetting: dto.UserSetting{BillingPreference: "wallet_only"}, PriceData: types.PriceData{UsePrice: true, ModelPrice: 100 / common.QuotaPerUnit, GroupRatioInfo: types.GroupRatioInfo{GroupRatio: 1}}}
		info.ChannelMeta = &relaycommon.ChannelMeta{ChannelId: 7, ChannelType: constant.ChannelTypeOpenAI, ChannelBaseUrl: upstream.URL, ApiKey: "fixture-upstream-key"}
		info.RequestURLPath = "/v1/images/generations"
		if apiErr := service.PreConsumeBilling(c, 100, info); apiErr != nil {
			c.Status(http.StatusServiceUnavailable)
			return
		}
		adaptor := openai.Adaptor{}
		adaptor.Init(info)
		response, requestErr := adaptor.DoRequest(c, info, strings.NewReader(`{"model":"gpt-image-2","n":1}`))
		if requestErr != nil {
			info.Billing.Refund(c)
			c.Status(503)
			return
		}
		upstreamResponse := response.(*http.Response)
		c.Set("image_studio_expected_size", "1024x1024")
		usage, apiErr := openai.OpenaiImageHandler(c, info, upstreamResponse)
		if apiErr != nil {
			info.Billing.Refund(c)
			c.Status(503)
			return
		}
		service.PostTextConsumeQuota(c, info, usage, nil)
	})
	f.engine.POST("/pg/image-tasks/generations", SubmitImageStudioTask(f.engine, false))
	f.engine.GET("/pg/image-tasks/:id", GetImageStudioTask)
	f.engine.GET("/pg/image-tasks/:id/result", GetImageStudioTaskResult)
	f.engine.PUT("/pg/image-tasks/:id/receipt", AcknowledgeImageStudioTask)
	f.engine.PUT("/pg/image-tasks/:id/lease", RenewImageStudioTaskLease)
	f.engine.DELETE("/pg/image-tasks/:id", CancelImageStudioTask)
	return f
}

func (f *imageTaskHTTPFixture) request(method, id, suffix, body string) *httptest.ResponseRecorder {
	path := "/pg/image-tasks/" + id + suffix
	if method == http.MethodPost {
		path = "/pg/image-tasks/generations"
	}
	request := httptest.NewRequest(method, path, strings.NewReader(body))
	request.Header.Set("Content-Type", gin.MIMEJSON)
	request.Header.Set("X-Image-Studio-Device", "00000000-0000-4000-8000-000000000009")
	request.Header.Set("X-Image-Task-Id", id)
	request.Header.Set("X-Image-Studio-Protocol", "2")
	response := httptest.NewRecorder()
	f.engine.ServeHTTP(response, request)
	return response
}

func imageTaskHTTPID(suffix int) string {
	return fmt.Sprintf("%013d-00000000-0000-4000-8000-%012d", time.Now().UnixMilli(), suffix)
}

func TestImageTaskHTTPRealRelayChargesOnlyReceiptAndKeepsOriginalPayer(t *testing.T) {
	for _, foreignKey := range []bool{false, true} {
		t.Run(fmt.Sprint(foreignKey), func(t *testing.T) {
			f := newImageTaskHTTPFixture(t, foreignKey)
			id := imageTaskHTTPID(1)
			submitted := f.request(http.MethodPost, id, "", `{"prompt":"fixture","aspect":"square"}`)
			require.Equal(t, 202, submitted.Code)
			assert.NotContains(t, submitted.Body.String(), "proof")
			assert.NotContains(t, submitted.Body.String(), "actor_id")
			<-f.started
			require.Equal(t, 202, f.request(http.MethodPost, id, "", `{"prompt":"fixture","aspect":"square"}`).Code)
			close(f.release)
			require.NoError(t, f.store.Close(context.Background()))
			var payer model.User
			payerID := 17
			if foreignKey {
				payerID = 18
			}
			require.NoError(t, model.DB.First(&payer, payerID).Error)
			assert.Equal(t, 9900, payer.Quota)
			assert.Zero(t, payer.UsedQuota)
			assert.Zero(t, payer.RequestCount)
			var count int64
			require.NoError(t, model.LOG_DB.Model(&model.Log{}).Count(&count).Error)
			assert.Zero(t, count)
			result := f.request(http.MethodGet, id, "/result", "")
			require.Equal(t, 200, result.Code, result.Body.String())
			assert.NotContains(t, result.Body.String(), "do-not-persist")
			var decoded struct {
				DeliveryToken string `json:"delivery_token"`
			}
			require.NoError(t, common.Unmarshal(result.Body.Bytes(), &decoded))
			require.Len(t, decoded.DeliveryToken, 64)
			body, _ := common.Marshal(map[string]string{"delivery_token": decoded.DeliveryToken})
			for i := 0; i < 2; i++ {
				receipt := f.request(http.MethodPut, id, "/receipt", string(body))
				require.Equal(t, 200, receipt.Code, receipt.Body.String())
				assert.Contains(t, receipt.Body.String(), `"state":"received"`)
			}
			cancel := f.request(http.MethodDelete, id, "", "")
			require.Equal(t, 200, cancel.Code)
			assert.Contains(t, cancel.Body.String(), `"state":"received"`)
			require.NoError(t, model.DB.First(&payer, payerID).Error)
			assert.Equal(t, 9900, payer.Quota)
			assert.Equal(t, 100, payer.UsedQuota)
			assert.Equal(t, 1, payer.RequestCount)
			require.NoError(t, model.LOG_DB.Model(&model.Log{}).Count(&count).Error)
			assert.EqualValues(t, 1, count)
			assert.EqualValues(t, 1, f.calls.Load())
			if foreignKey {
				var actor model.User
				var token model.Token
				require.NoError(t, model.DB.First(&actor, 17).Error)
				require.NoError(t, model.DB.First(&token, 3).Error)
				assert.Equal(t, 10000, actor.Quota)
				assert.Equal(t, 9900, token.RemainQuota)
			}
		})
	}
}

func TestImageTaskHTTPPauseCancelsUpstreamAndNoFeeOrLateReceipt(t *testing.T) {
	f := newImageTaskHTTPFixture(t, true)
	id := imageTaskHTTPID(2)
	require.Equal(t, 202, f.request(http.MethodPost, id, "", `{"prompt":"fixture"}`).Code)
	<-f.started
	cancel := f.request(http.MethodDelete, id, "", "")
	require.Equal(t, 200, cancel.Code)
	assert.Contains(t, cancel.Body.String(), `"state":"cancelled"`)
	<-f.cancelled
	require.NoError(t, f.store.Close(context.Background()))
	assert.Equal(t, 410, f.request(http.MethodGet, id, "/result", "").Code)
	assert.Equal(t, 409, f.request(http.MethodPut, id, "/receipt", `{"delivery_token":"`+strings.Repeat("b", 64)+`"}`).Code)
	assert.Equal(t, 202, f.request(http.MethodPost, id, "", `{"prompt":"fixture"}`).Code)
	var payer model.User
	var token model.Token
	require.NoError(t, model.DB.First(&payer, 18).Error)
	require.NoError(t, model.DB.First(&token, 3).Error)
	assert.Equal(t, 10000, payer.Quota)
	assert.Equal(t, 10000, token.RemainQuota)
	assert.Zero(t, payer.UsedQuota)
	assert.EqualValues(t, 1, f.calls.Load())
}

func TestImageTaskHTTPStaleClientAndUnstartedCancellationNeverCharge(t *testing.T) {
	f := newImageTaskHTTPFixture(t, false)
	id := imageTaskHTTPID(3)
	request := httptest.NewRequest(http.MethodPost, "/pg/image-tasks/generations", strings.NewReader(`{"prompt":"fixture"}`))
	request.Header.Set("X-Image-Studio-Device", "00000000-0000-4000-8000-000000000009")
	request.Header.Set("X-Image-Task-Id", id)
	stale := httptest.NewRecorder()
	f.engine.ServeHTTP(stale, request)
	assert.Equal(t, 409, stale.Code)
	assert.Equal(t, 200, f.request(http.MethodDelete, id, "", "").Code)
	late := f.request(http.MethodPost, id, "", `{"prompt":"fixture"}`)
	assert.Equal(t, 202, late.Code)
	assert.Contains(t, late.Body.String(), `"state":"cancelled"`)
	assert.Zero(t, f.calls.Load())
	var payer model.User
	require.NoError(t, model.DB.First(&payer, 17).Error)
	assert.Equal(t, 10000, payer.Quota)
}

func TestImageTaskHTTPLeaseLossAndRestartRefundBufferedResult(t *testing.T) {
	for _, restart := range []bool{false, true} {
		t.Run(fmt.Sprint(restart), func(t *testing.T) {
			f := newImageTaskHTTPFixture(t, true)
			id := imageTaskHTTPID(4)
			require.Equal(t, 202, f.request(http.MethodPost, id, "", `{"prompt":"fixture"}`).Code)
			<-f.started
			close(f.release)
			require.NoError(t, f.store.Close(context.Background()))
			if restart {
				var err error
				f.store, err = service.OpenImageTaskStore(f.directory)
				require.NoError(t, err)
				service.ImageTasks = f.store
			} else {
				require.NoError(t, model.DB.Model(&model.ImageTaskBilling{}).Where("task_id = ?", id).Update("lease_until", time.Now().Add(-time.Second).Unix()).Error)
				require.NoError(t, f.store.Cleanup())
			}
			assert.Equal(t, 410, f.request(http.MethodGet, id, "/result", "").Code)
			cancel := f.request(http.MethodDelete, id, "", "")
			require.Equal(t, 200, cancel.Code)
			assert.Contains(t, cancel.Body.String(), `"state":"cancelled"`)
			var payer model.User
			var token model.Token
			require.NoError(t, model.DB.First(&payer, 18).Error)
			require.NoError(t, model.DB.First(&token, 3).Error)
			assert.Equal(t, 10000, payer.Quota)
			assert.Equal(t, 10000, token.RemainQuota)
		})
	}
}

func TestImageTaskHTTPPersistenceFailureDoesNotExposeOrChargeResult(t *testing.T) {
	for _, failure := range []string{"result", "billing"} {
		t.Run(failure, func(t *testing.T) {
			f := newImageTaskHTTPFixture(t, true)
			id := imageTaskHTTPID(5)
			require.Equal(t, 202, f.request(http.MethodPost, id, "", `{"prompt":"fixture"}`).Code)
			<-f.started
			if failure == "result" {
				require.NoError(t, os.Mkdir(filepath.Join(f.directory, id+".image"), 0700))
			} else {
				name := "image-task-stage-failure"
				require.NoError(t, model.DB.Callback().Update().Before("gorm:update").Register(name, func(tx *gorm.DB) {
					if record, ok := tx.Statement.Dest.(*model.ImageTaskBilling); ok && record.State == "ready" {
						tx.AddError(fmt.Errorf("injected staging failure"))
					}
				}))
				t.Cleanup(func() { _ = model.DB.Callback().Update().Remove(name) })
			}
			close(f.release)
			require.NoError(t, f.store.Close(context.Background()))
			assert.Equal(t, 410, f.request(http.MethodGet, id, "/result", "").Code)
			var payer model.User
			var token model.Token
			require.NoError(t, model.DB.First(&payer, 18).Error)
			require.NoError(t, model.DB.First(&token, 3).Error)
			assert.Equal(t, 10000, payer.Quota)
			assert.Equal(t, 10000, token.RemainQuota)
			assert.Zero(t, payer.UsedQuota)
		})
	}
}

func TestImageTaskCancelledWorkerKeepsAdmissionSlotUntilExit(t *testing.T) {
	f := newImageTaskHTTPFixture(t, false)
	started, cancelObserved, release := make(chan struct{}), make(chan struct{}), make(chan struct{})
	t.Cleanup(func() { close(release) })
	id := imageTaskHTTPID(6)
	_, err := f.store.StartDelivery(context.Background(), 17, "device-a", id, "input", func(ctx context.Context) error {
		close(started)
		<-ctx.Done()
		close(cancelObserved)
		<-release
		return ctx.Err()
	})
	require.NoError(t, err)
	<-started
	_, err = f.store.StartDelivery(context.Background(), 18, "device-b", imageTaskHTTPID(7), "input", func(ctx context.Context) error { <-release; return nil })
	require.NoError(t, err)
	_, err = f.store.CancelDelivery(17, "device-a", id)
	require.NoError(t, err)
	<-cancelObserved
	_, err = f.store.StartDelivery(context.Background(), 17, "device-a", imageTaskHTTPID(8), "input", func(context.Context) error { return nil })
	assert.ErrorIs(t, err, service.ErrImageTaskBusy)
	_, err = f.store.StartDelivery(context.Background(), 19, "device-c", imageTaskHTTPID(9), "input", func(context.Context) error { return nil })
	assert.ErrorIs(t, err, service.ErrImageTaskBusy)
}

func TestImageTaskHTTPLegacyPaidResultRemainsReadableWithoutRefund(t *testing.T) {
	f := newImageTaskHTTPFixture(t, false)
	id := imageTaskHTTPID(10)
	device := "00000000-0000-4000-8000-000000000009"
	_, err := f.store.Start(context.Background(), 17, device, id, "legacy", func(ctx context.Context) error {
		return service.PersistImageTaskResult(ctx, []byte(`{"data":[{"b64_json":"legacy-paid-image"}]}`))
	})
	require.NoError(t, err)
	require.NoError(t, f.store.Close(context.Background()))
	assert.Equal(t, 409, f.request(http.MethodDelete, id, "", "").Code)
	result := f.request(http.MethodGet, id, "/result", "")
	require.Equal(t, 200, result.Code)
	assert.NotContains(t, result.Body.String(), "delivery_token")
	request := httptest.NewRequest(http.MethodPut, "/pg/image-tasks/"+id+"/receipt", strings.NewReader(`{}`))
	request.Header.Set("X-Image-Studio-Device", device)
	receipt := httptest.NewRecorder()
	f.engine.ServeHTTP(receipt, request)
	assert.Equal(t, 204, receipt.Code)
	var count int64
	require.NoError(t, model.DB.Model(&model.ImageTaskBilling{}).Count(&count).Error)
	assert.Zero(t, count)
}

func TestImageTaskCleanupDoesNotQueryTerminalLedgerPerHistoryItem(t *testing.T) {
	f := newImageTaskHTTPFixture(t, false)
	require.Equal(t, 200, f.request(http.MethodDelete, imageTaskHTTPID(11), "", "").Code)
	var taskQueries atomic.Int32
	name := "count-image-task-queries"
	require.NoError(t, model.DB.Callback().Query().Before("gorm:query").Register(name, func(tx *gorm.DB) {
		if tx.Statement.Table == "image_task_billings" {
			taskQueries.Add(1)
		}
	}))
	t.Cleanup(func() { _ = model.DB.Callback().Query().Remove(name) })
	require.NoError(t, f.store.Cleanup())
	assert.EqualValues(t, 1, taskQueries.Load(), "only the bounded outbox query, not a query per terminal history item")
}
