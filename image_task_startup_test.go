package main

import (
	"context"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/model"
	"github.com/QuantumNous/new-api/router"
	"github.com/QuantumNous/new-api/service"
	"github.com/gin-gonic/gin"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"gorm.io/gorm"
)

// Each invocation starts a new process with no pre-initialized DB globals.
// This covers the production InitResources dependency order, not a service
// fixture that has already migrated the delivery tables before opening tasks.
func TestImageTaskResourceStartupAndRestartRecovery(t *testing.T) {
	executable, err := os.Executable()
	require.NoError(t, err)
	for _, logDSN := range []string{"", "local"} {
		t.Run("log_dsn="+logDSN, func(t *testing.T) {
			directory := t.TempDir()
			for _, phase := range []string{"first", "restart", "repeat_restart"} {
				if !t.Run(phase, func(t *testing.T) {
					ctx, cancel := context.WithTimeout(context.Background(), 45*time.Second)
					defer cancel()
					command := exec.CommandContext(ctx, executable, "-test.run=^TestImageTaskResourceStartupChild$", "-test.v")
					command.Dir = directory
					// No developer/CI DB, Redis, secrets, .env or spool is inherited.
					// SQLite's explicit log DSN opens a separate GORM connection to
					// the same file; this exercises InitLogDB/migrateLOGDB, not an
					// external MySQL/PostgreSQL server.
					command.Env = []string{
						"IMAGE_TASK_STARTUP_TEST_PHASE=" + phase,
						"SQLITE_PATH=" + filepath.Join(directory, "startup.db"),
						"LOG_SQL_DSN=" + logDSN,
						"IMAGE_STUDIO_TASK_DIR=" + filepath.Join(directory, "spool"),
						"TMPDIR=" + directory,
						"SESSION_SECRET=startup-test-session-secret",
						"CRYPTO_SECRET=startup-test-crypto-secret",
						"NODE_NAME=startup-test",
						"SQL_MAX_OPEN_CONNS=1",
						"SQL_MAX_IDLE_CONNS=1",
						"GIN_MODE=release",
					}
					output, runErr := command.CombinedOutput()
					require.NoError(t, ctx.Err(), "startup child timed out: %s", output)
					require.NoError(t, runErr, "startup child failed: %s", output)
				}) {
					break
				}
			}
		})
	}
}

func TestImageTaskResourceStartupChild(t *testing.T) {
	phase := os.Getenv("IMAGE_TASK_STARTUP_TEST_PHASE")
	if phase == "" {
		t.Skip("only launched by the isolated startup regression")
	}
	require.Nil(t, model.DB)
	require.Nil(t, model.LOG_DB)
	require.NoError(t, InitResources())
	require.NotNil(t, service.ImageTasks)
	require.False(t, common.RedisEnabled, "Redis initialization must precede image recovery/cache invalidation")
	require.True(t, model.DB.Migrator().HasTable(&model.ImageTaskBilling{}))
	require.True(t, model.LOG_DB.Migrator().HasTable(&model.ImageTaskLogReceipt{}))
	if os.Getenv("LOG_SQL_DSN") == "local" {
		require.NotSame(t, model.DB, model.LOG_DB)
	}
	t.Cleanup(func() {
		require.NoError(t, service.ImageTasks.Close(context.Background()))
		require.NoError(t, model.CloseDB())
	})

	if phase == "first" {
		// Leave reserved attempts and a committed-but-unlogged delivery on
		// disk, as after a process exit between the durable transaction steps.
		require.NoError(t, model.DB.Exec("ALTER TABLE users ADD COLUMN internal_id INTEGER NULL").Error)
		for i, user := range []model.User{{Id: 123456, Username: "payer", AffCode: "payer", Quota: 1000}, {Id: 234567, Username: "actor", AffCode: "actor", Quota: 1000}} {
			require.NoError(t, model.DB.Session(&gorm.Session{SkipHooks: true}).Create(&user).Error)
			require.NoError(t, model.DB.Table("users").Where("id = ?", user.Id).Update("internal_id", i+1).Error)
		}
		for key, value := range map[string]string{model.O031MigrationVersion: "1", model.O031CleanupState: model.O031CleanupClean, model.O031SchemaState: model.O031SchemaPrepared} {
			require.NoError(t, model.DB.Create(&model.Option{Key: key, Value: value}).Error)
		}
		require.NoError(t, model.DB.Exec("CREATE UNIQUE INDEX idx_users_internal_id ON users(internal_id)").Error)
		require.NoError(t, model.DB.Create(&model.Token{Id: 10, UserId: 123456, Key: "startup-test-key", RemainQuota: 1000, ExpiredTime: -1, Status: common.TokenStatusEnabled}).Error)
		require.NoError(t, model.DB.Create(&model.Channel{Id: 7, Name: "startup-test"}).Error)
		for _, id := range []string{"startup-pending", "startup-ready", "startup-delivered"} {
			_, err := model.CreateImageTaskBilling(id, 234567, strings.Repeat("a", 64), time.Now().Add(time.Hour).Unix())
			require.NoError(t, err)
			_, err = model.ReserveImageTaskBilling(model.ImageTaskReserve{TaskID: id, UserID: 123456, TokenID: 10, Preference: "wallet_only", Quota: 100})
			require.NoError(t, err)
		}
		for _, id := range []string{"startup-ready", "startup-delivered"} {
			require.NoError(t, model.StageImageTaskBilling(id, strings.Repeat("b", 64), model.Log{UserId: 123456, Username: "payer", CreatedAt: time.Now().Unix(), Type: model.LogTypeConsume, Quota: 100, TokenId: 10, ChannelId: 7, ModelName: "gpt-image-2", RequestId: id}))
		}
		_, err := model.FinishImageTaskBilling("startup-delivered", strings.Repeat("b", 64), true, time.Now().Unix())
		require.NoError(t, err)
		var payer model.User
		require.NoError(t, model.DB.First(&payer, 123456).Error)
		assert.Equal(t, 700, payer.Quota)
	} else {
		for id, state := range map[string]string{"startup-pending": "cancelled", "startup-ready": "cancelled", "startup-delivered": "received"} {
			record, err := model.GetImageTaskBilling(id, 234567, strings.Repeat("a", 64))
			require.NoError(t, err)
			assert.Equal(t, state, record.State)
		}
		var payer, actor model.User
		var token model.Token
		require.NoError(t, model.DB.First(&payer, 123456).Error)
		require.NoError(t, model.DB.First(&actor, 234567).Error)
		require.NoError(t, model.DB.First(&token, 10).Error)
		assert.Equal(t, 900, payer.Quota)
		assert.Equal(t, 100, payer.UsedQuota)
		assert.Equal(t, 1, payer.RequestCount)
		assert.Equal(t, 1000, actor.Quota)
		assert.Equal(t, 900, token.RemainQuota)
		assert.Equal(t, 100, token.UsedQuota)
		var logCount, receiptCount int64
		require.NoError(t, model.LOG_DB.Model(&model.Log{}).Where("request_id = ?", "startup-delivered").Count(&logCount).Error)
		require.NoError(t, model.LOG_DB.Model(&model.ImageTaskLogReceipt{}).Where("task_id = ?", "startup-delivered").Count(&receiptCount).Error)
		assert.EqualValues(t, 1, logCount)
		assert.EqualValues(t, 1, receiptCount)
		require.True(t, model.DB.Migrator().HasIndex(&model.User{}, "idx_users_internal_id"), "startup must preserve the registration index guard")
	}

	// Verify the initialized process can serve the real public health route.
	gin.SetMode(gin.ReleaseMode)
	engine := gin.New()
	router.SetApiRouter(engine)
	response := httptest.NewRecorder()
	engine.ServeHTTP(response, httptest.NewRequest(http.MethodGet, "/api/status", nil))
	require.Equal(t, http.StatusOK, response.Code)
	assert.Contains(t, response.Body.String(), `"success":true`)
}
