package controller

import (
	"bytes"
	"encoding/base64"
	"fmt"
	"image"
	"image/png"
	"io"
	"net/http"
	"net/http/httptest"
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
	"gorm.io/gorm"
)

func setupStudioKey(t *testing.T) (*gorm.DB, *model.Token, *model.ImageStudioKey) {
	t.Helper()
	db := setupModelListControllerTestDB(t)
	require.NoError(t, db.AutoMigrate(&model.Token{}, &model.ImageStudioKey{}, &model.Log{}, &model.UserSubscription{}, &model.BonusBalance{}, &model.WalletConsumeRecord{}))
	for _, id := range []int{101, 102} {
		insertModelListUser(t, db, id, fmt.Sprintf("studio-%d", id), "default")
		require.NoError(t, db.Model(&model.User{}).Where("id = ?", id).Updates(map[string]any{"quota": 20000, "setting": `{"billing_preference":"wallet_only"}`}).Error)
	}
	token := &model.Token{UserId: 101, Key: strings.Repeat("a", 44) + "1234", Status: common.TokenStatusEnabled, ExpiredTime: -1, RemainQuota: 15000, Name: "shared-image-key", ModelLimitsEnabled: true, ModelLimits: service.ImageStudioModel}
	require.NoError(t, db.Create(token).Error)
	binding := &model.ImageStudioKey{UserID: 102, TokenID: token.Id, KeyHash: model.ImageStudioKeyHash(token.Key), KeyTail: "1234", Mode: "key"}
	require.NoError(t, model.StoreImageStudioKey(binding, "0"))
	return db, token, binding
}

func studioKeySettingsRequest(actor int, method, body string) *httptest.ResponseRecorder {
	engine := gin.New()
	engine.Handle(method, "/settings", func(c *gin.Context) { c.Set("id", actor) }, ImageStudioKeySettings)
	request := httptest.NewRequest(method, "/settings", strings.NewReader(body))
	request.Header.Set("Content-Type", gin.MIMEJSON)
	recorder := httptest.NewRecorder()
	engine.ServeHTTP(recorder, request)
	return recorder
}

func TestImageStudioKeyRequiresDashboardLogin(t *testing.T) {
	for _, actor := range []int{0, 102} {
		t.Run(fmt.Sprintf("actor-%d", actor), func(t *testing.T) {
			engine := gin.New()
			engine.Use(func(c *gin.Context) {
				c.Set("id", actor)
				c.Set("use_access_token", actor > 0)
			})
			engine.GET("/settings", ImageStudioKeySettings)
			engine.POST("/pg/images/generations", ImageStudioErrorProjection(), middleware.ImageStudioFunding(), func(c *gin.Context) {
				t.Fatal("unauthenticated or PAT-only caller reached image generation")
			})
			engine.POST("/pg/images/edits", ImageStudioErrorProjection(), middleware.ImageStudioFunding(), func(c *gin.Context) {
				t.Fatal("unauthenticated or PAT-only caller reached image edit")
			})
			for _, request := range []*http.Request{
				httptest.NewRequest(http.MethodGet, "/settings", nil),
				httptest.NewRequest(http.MethodPost, "/pg/images/generations", nil),
				httptest.NewRequest(http.MethodPost, "/pg/images/edits", nil),
			} {
				recorder := httptest.NewRecorder()
				engine.ServeHTTP(recorder, request)
				assert.Equal(t, http.StatusForbidden, recorder.Code)
				assert.Equal(t, "IMAGE_STUDIO_SESSION_REQUIRED", gjson.GetBytes(recorder.Body.Bytes(), "error.code").String())
			}
		})
	}
}

func TestImageStudioKeyValidationSaveAndRemovalAreIsolated(t *testing.T) {
	db, token, binding := setupStudioKey(t)
	// Validation does not save, mutate token quota, or create a model request.
	verified := studioKeySettingsRequest(101, http.MethodPost, fmt.Sprintf(`{"key":"sk-%s"}`, token.Key))
	require.Equal(t, 200, verified.Code)
	assert.Equal(t, "valid", gjson.GetBytes(verified.Body.Bytes(), "data.status").String())
	assert.NotContains(t, verified.Body.String(), token.Key)
	missing, err := model.GetImageStudioKey(101)
	require.NoError(t, err)
	assert.Equal(t, "0", missing.Revision)
	assert.Zero(t, missing.TokenID)
	// Another logged-in user cannot choose the binding owner or payer by ID.
	forged := studioKeySettingsRequest(101, http.MethodPut, `{"user_id":"102","mode":"account","revision":"0"}`)
	assert.Equal(t, 400, forged.Code)
	current := studioKeySettingsRequest(102, http.MethodGet, "")
	require.Equal(t, 200, current.Code)
	assert.Equal(t, "no-store", current.Header().Get("Cache-Control"))
	for _, secret := range []string{token.Key, binding.KeyHash, "model_limits", "user_id", "token_id"} {
		assert.NotContains(t, current.Body.String(), secret)
	}
	// Replacement is forbidden even if the caller knows another valid key.
	replacement := studioKeySettingsRequest(102, http.MethodPut, fmt.Sprintf(`{"key":"sk-%s","mode":"key","revision":"%s"}`, token.Key, binding.Revision))
	assert.Equal(t, 400, replacement.Code)
	removed := studioKeySettingsRequest(102, http.MethodDelete, fmt.Sprintf(`{"revision":"%s"}`, binding.Revision))
	require.Equal(t, 200, removed.Code)
	assert.Equal(t, "account", gjson.GetBytes(removed.Body.Bytes(), "data.mode").String())
	assert.Equal(t, gjson.Null, gjson.GetBytes(removed.Body.Bytes(), "data.key").Type)
	newRevision := gjson.GetBytes(removed.Body.Bytes(), "data.revision").String()
	assert.NotEqual(t, binding.Revision, newRevision)
	var unchanged model.Token
	require.NoError(t, db.First(&unchanged, token.Id).Error)
	assert.Equal(t, token.Key, unchanged.Key)
	assert.Equal(t, 15000, unchanged.RemainQuota)
	assert.Equal(t, common.TokenStatusEnabled, unchanged.Status)
	saved := studioKeySettingsRequest(102, http.MethodPut, fmt.Sprintf(`{"key":"sk-%s","mode":"key","revision":"%s"}`, token.Key, newRevision))
	require.Equal(t, 200, saved.Code)
	assert.Equal(t, "key", gjson.GetBytes(saved.Body.Bytes(), "data.mode").String())
	stale := studioKeySettingsRequest(102, http.MethodDelete, fmt.Sprintf(`{"revision":"%s"}`, newRevision))
	assert.Equal(t, 409, stale.Code)
	assert.NotContains(t, saved.Body.String(), token.Key)
}

func TestImageStudioKeyPolicyFailuresNeverReachRelayOrFallback(t *testing.T) {
	cases := []struct {
		name   string
		change func(*gorm.DB, *model.Token, *model.ImageStudioKey) error
		code   string
	}{
		{"disabled key", func(db *gorm.DB, token *model.Token, _ *model.ImageStudioKey) error {
			return db.Model(token).Update("status", common.TokenStatusDisabled).Error
		}, service.StudioKeyInvalid},
		{"deleted key", func(db *gorm.DB, token *model.Token, _ *model.ImageStudioKey) error { return db.Delete(token).Error }, service.StudioKeyInvalid},
		{"rotated key", func(db *gorm.DB, token *model.Token, _ *model.ImageStudioKey) error {
			return db.Model(token).Update("key", strings.Repeat("b", 48)).Error
		}, service.StudioKeyInvalid},
		{"expired key", func(db *gorm.DB, token *model.Token, _ *model.ImageStudioKey) error {
			return db.Model(token).Update("expired_time", 1).Error
		}, service.StudioKeyInvalid},
		{"exhausted key", func(db *gorm.DB, token *model.Token, _ *model.ImageStudioKey) error {
			return db.Model(token).Update("remain_quota", 0).Error
		}, service.StudioKeyQuota},
		{"forbidden model", func(db *gorm.DB, token *model.Token, _ *model.ImageStudioKey) error {
			return db.Model(token).Update("model_limits", "text-only").Error
		}, service.StudioKeyAccess},
		{"forbidden ip", func(db *gorm.DB, token *model.Token, _ *model.ImageStudioKey) error {
			return db.Model(token).Update("allow_ips", "10.0.0.1").Error
		}, service.StudioKeyAccess},
		{"forbidden group", func(db *gorm.DB, token *model.Token, _ *model.ImageStudioKey) error {
			return db.Model(token).Update("group", "nonexistent-private").Error
		}, service.StudioKeyAccess},
		{"disabled payer", func(db *gorm.DB, token *model.Token, _ *model.ImageStudioKey) error {
			return db.Model(&model.User{}).Where("id = ?", token.UserId).Update("status", common.UserStatusDisabled).Error
		}, service.StudioKeyInvalid},
		{"removed in another tab", func(_ *gorm.DB, _ *model.Token, binding *model.ImageStudioKey) error {
			copy := *binding
			copy.Mode, copy.TokenID = "account", 0
			return model.StoreImageStudioKey(&copy, binding.Revision)
		}, service.StudioKeyChanged},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			db, token, binding := setupStudioKey(t)
			require.NoError(t, tc.change(db, token, binding))
			called := false
			engine := gin.New()
			engine.POST("/pg/images/generations", func(c *gin.Context) { c.Set("id", 102) }, ImageStudioErrorProjection(), middleware.ImageStudioFunding(), func(c *gin.Context) { called = true })
			request := httptest.NewRequest(http.MethodPost, "/pg/images/generations", nil)
			request.Header.Set("X-Image-Studio-Funding-Revision", binding.Revision)
			recorder := httptest.NewRecorder()
			engine.ServeHTTP(recorder, request)
			assert.False(t, called)
			assert.Equal(t, tc.code, gjson.GetBytes(recorder.Body.Bytes(), "error.code").String())
			var actor model.User
			require.NoError(t, db.First(&actor, 102).Error)
			assert.Equal(t, 20000, actor.Quota)
		})
	}
}

func TestImageStudioKeyRelayChargesPayerAndRealTokenForAllPresets(t *testing.T) {
	for _, tc := range []struct {
		aspect        string
		width, height int
		failure       string
		edit          bool
		variant       string
	}{
		{"square", 1024, 1024, "", false, ""}, {"landscape", 1536, 1024, "", false, ""}, {"portrait", 1024, 1536, "", false, ""},
		{"square", 1024, 1024, "upstream", false, ""}, {"square", 1024, 1024, "payer balance", false, ""}, {"square", 1024, 1024, "token quota", false, ""},
		{"square", 1024, 1024, "", true, ""}, {"landscape", 1536, 1024, "", true, ""}, {"portrait", 1024, 1536, "", true, ""},
		{"square", 1024, 1024, "upstream", true, ""}, {"square", 1024, 1024, "payer balance", true, ""}, {"square", 1024, 1024, "token quota", true, ""},
		{"square", 1024, 1024, "invalid reference", true, ""},
		{"portrait_9_16", 720, 1280, "", true, "gpt-image-2.6-sunburst"},
		{"square", 1024, 1024, "", false, "gpt-image-2.5-flare"},
		{"square", 1024, 1024, "denied", true, "gpt-image-2.5-sunburst"},
		{"square", 1024, 1024, "denied", false, "gpt-image-2.6-flare"},
	} {
		t.Run(fmt.Sprintf("%s-%s-%s-edit=%t", tc.variant, tc.aspect, tc.failure, tc.edit), func(t *testing.T) {
			db, token, binding := setupStudioKey(t)
			selected := service.ImageStudioModel
			if tc.variant != "" {
				selected = tc.variant
				if tc.failure != "denied" {
					require.NoError(t, db.Model(token).Update("model_limits", selected).Error)
				}
			}
			initialPayer, initialToken := 20000, 15000
			if tc.failure == "payer balance" {
				initialPayer = 1
				require.NoError(t, db.Model(&model.User{}).Where("id = ?", 101).Update("quota", initialPayer).Error)
			}
			if tc.failure == "token quota" {
				initialToken = 1
				require.NoError(t, db.Model(token).Update("remain_quota", initialToken).Error)
			}
			service.InitHttpClient()
			oldMemory, oldBatch, oldLog, oldQuota := common.MemoryCacheEnabled, common.BatchUpdateEnabled, common.LogConsumeEnabled, common.QuotaPerUnit
			oldPrices, err := common.Marshal(ratio_setting.GetModelPriceCopy())
			require.NoError(t, err)
			oldGroups, err := common.Marshal(ratio_setting.GetGroupRatioCopy())
			require.NoError(t, err)
			t.Cleanup(func() {
				common.MemoryCacheEnabled, common.BatchUpdateEnabled, common.LogConsumeEnabled, common.QuotaPerUnit = oldMemory, oldBatch, oldLog, oldQuota
				require.NoError(t, ratio_setting.UpdateModelPriceByJSONString(string(oldPrices)))
				require.NoError(t, ratio_setting.UpdateGroupRatioByJSONString(string(oldGroups)))
			})
			common.MemoryCacheEnabled, common.BatchUpdateEnabled, common.LogConsumeEnabled, common.QuotaPerUnit = false, false, true, 500000
			t.Cleanup(func() {
				require.Eventually(t, func() bool { return gopool.WorkerCount() == 0 }, 3*time.Second, time.Millisecond)
			})
			require.NoError(t, ratio_setting.UpdateModelPriceByJSONString(fmt.Sprintf(`{"%s":0.01}`, selected)))
			require.NoError(t, ratio_setting.UpdateGroupRatioByJSONString(`{"default":1}`))
			var encoded bytes.Buffer
			require.NoError(t, png.Encode(&encoded, image.NewNRGBA(image.Rect(0, 0, tc.width, tc.height))))
			var sends atomic.Int32
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				sends.Add(1)
				if tc.edit {
					assert.Equal(t, "/v1/images/edits", r.URL.Path)
					if assert.NoError(t, r.ParseMultipartForm(1024*1024)) {
						defer r.MultipartForm.RemoveAll()
						assert.Equal(t, "orbit-image-pro/"+selected, r.PostForm.Get("model"))
						if tc.aspect == "portrait_9_16" {
							assert.Equal(t, "864x1536", r.PostForm.Get("size"))
						} else {
							assert.Equal(t, fmt.Sprintf("%dx%d", tc.width, tc.height), r.PostForm.Get("size"))
						}
						assert.Len(t, r.MultipartForm.File["image"], 1)
					}
				} else {
					var request dto.ImageRequest
					if assert.NoError(t, common.DecodeJson(r.Body, &request)) {
						assert.Equal(t, "orbit-image-pro/"+selected, request.Model)
						assert.Equal(t, fmt.Sprintf("%dx%d", tc.width, tc.height), request.Size)
					}
				}
				w.Header().Set("Content-Type", "application/json")
				if tc.failure == "upstream" {
					w.WriteHeader(http.StatusTooManyRequests)
					_, _ = io.WriteString(w, `{"error":{"message":"fake upstream failure"}}`)
					return
				}
				_, _ = io.WriteString(w, fmt.Sprintf(`{"data":[{"b64_json":"%s"}]}`, base64.StdEncoding.EncodeToString(encoded.Bytes())))
			}))
			defer server.Close()
			baseURL, autoBan := server.URL, 0
			channel := &model.Channel{Type: constant.ChannelTypeOpenAI, Name: "local-only", Key: "fake-upstream-key", BaseURL: &baseURL, Models: selected, Group: "default", Status: common.ChannelStatusEnabled, AutoBan: &autoBan, ModelMapping: common.GetPointer(fmt.Sprintf(`{"%s":"orbit-image-pro/%s"}`, selected, selected))}
			require.NoError(t, db.Create(channel).Error)
			require.NoError(t, db.Create(&model.Ability{Group: "default", Model: selected, ChannelId: channel.Id, Enabled: true}).Error)
			engine := gin.New()
			path := "/pg/images/generations"
			if tc.edit {
				path = "/pg/images/edits"
			}
			engine.POST(path, func(c *gin.Context) { c.Set("id", 102); c.Set(common.RequestIdKey, "delegated-"+tc.aspect) }, ImageStudioErrorProjection(), middleware.ImageStudioFunding(), middleware.Distribute(), ImageStudio)
			request := httptest.NewRequest(http.MethodPost, "/pg/images/generations", strings.NewReader(fmt.Sprintf(`{"prompt":"test scene","aspect":"%s"}`, tc.aspect)))
			request.Header.Set("Content-Type", gin.MIMEJSON)
			if tc.edit {
				reference := encoded.Bytes()
				if tc.failure == "invalid reference" {
					reference = []byte("invalid-image")
				}
				request = studioEditWithModel(t, tc.aspect, tc.variant, reference)
			} else if tc.variant != "" {
				request = httptest.NewRequest(http.MethodPost, path, strings.NewReader(fmt.Sprintf(`{"prompt":"test scene","aspect":"%s","model":"%s"}`, tc.aspect, tc.variant)))
				request.Header.Set("Content-Type", gin.MIMEJSON)
			}
			request.Header.Set("X-Image-Studio-Funding-Revision", binding.Revision)
			recorder := httptest.NewRecorder()
			engine.ServeHTTP(recorder, request)
			wantCharge, wantCalls, wantLogs, wantStatus := 5000, int32(1), 1, 200
			if tc.failure != "" {
				wantCharge, wantLogs, wantStatus = 0, 0, 403
				if tc.failure == "upstream" {
					wantStatus = 429
				} else {
					wantCalls = 0
					if tc.failure == "invalid reference" {
						wantStatus = 400
					}
				}
			}
			require.Equal(t, wantStatus, recorder.Code, recorder.Body.String())
			if tc.failure == "denied" {
				assert.Equal(t, service.StudioKeyAccess, gjson.GetBytes(recorder.Body.Bytes(), "error.code").String())
			}
			assert.Equal(t, wantCalls, sends.Load())
			// Failed upstream requests refund both payer and token through the
			// existing asynchronous refund worker; never touch the logged-in user.
			require.EventuallyWithT(t, func(collect *assert.CollectT) {
				var payer model.User
				if assert.NoError(collect, db.First(&payer, 101).Error) {
					assert.Equal(collect, initialPayer-wantCharge, payer.Quota)
				}
				var actualToken model.Token
				if assert.NoError(collect, db.First(&actualToken, token.Id).Error) {
					assert.Equal(collect, initialToken-wantCharge, actualToken.RemainQuota)
					assert.Equal(collect, wantCharge, actualToken.UsedQuota)
				}
			}, 3*time.Second, 10*time.Millisecond)
			var actor model.User
			require.NoError(t, db.First(&actor, 102).Error)
			assert.Equal(t, 20000, actor.Quota)
			var logs []model.Log
			require.NoError(t, db.Where("type = ?", model.LogTypeConsume).Find(&logs).Error)
			require.Len(t, logs, wantLogs)
			if wantLogs > 0 {
				assert.Equal(t, selected, logs[0].ModelName)
				assert.Equal(t, 101, logs[0].UserId)
				assert.Equal(t, token.Id, logs[0].TokenId)
				assert.Equal(t, int64(102), gjson.Get(logs[0].Other, "admin_info.image_studio_actor_id").Int())
			}
		})
	}
}
