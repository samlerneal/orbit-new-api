package controller

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/constant"
	"github.com/QuantumNous/new-api/model"
	"github.com/gin-gonic/gin"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestRegistrationSucceedsAfterO031IndexRepair(t *testing.T) {
	db := setupManageUserTestDB(t)
	require.NoError(t, db.Exec("DROP INDEX idx_users_internal_id").Error)
	require.NoError(t, db.Create(&model.Option{Key: model.O031SchemaState, Value: model.O031SchemaPrepared}).Error)
	previousEmail, previousRegister, previousPassword, previousToken := common.EmailVerificationEnabled, common.RegisterEnabled, common.PasswordRegisterEnabled, constant.GenerateDefaultToken
	common.EmailVerificationEnabled, common.RegisterEnabled, common.PasswordRegisterEnabled, constant.GenerateDefaultToken = true, true, true, false
	t.Cleanup(func() {
		common.EmailVerificationEnabled, common.RegisterEnabled, common.PasswordRegisterEnabled, constant.GenerateDefaultToken = previousEmail, previousRegister, previousPassword, previousToken
	})
	const email = "index-repair@example.com"
	const code = "654321"
	common.RegisterVerificationCodeWithKey(email, code, common.EmailVerificationPurpose)
	t.Cleanup(func() { common.DeleteVerificationCodeWithKey(email, code, common.EmailVerificationPurpose) })
	for _, repaired := range []bool{false, true} {
		if repaired {
			require.NoError(t, model.RepairO031UserCreationIndex(db))
		}
		recorder := httptest.NewRecorder()
		ctx, _ := gin.CreateTestContext(recorder)
		ctx.Request = httptest.NewRequest(http.MethodPost, "/api/user/register", strings.NewReader(`{"username":"index-repair","password":"Password123","email":"index-repair@example.com","verification_code":"654321"}`))
		ctx.Request.Header.Set("Content-Type", "application/json")
		Register(ctx)
		var response struct {
			Success bool   `json:"success"`
			Message string `json:"message"`
		}
		require.NoError(t, common.Unmarshal(recorder.Body.Bytes(), &response))
		assert.Equal(t, repaired, response.Success)
		assert.NotContains(t, recorder.Body.String(), "internal_id")
		if !repaired {
			assert.Equal(t, model.ErrO031UserCreationNotReady.Error(), response.Message)
		}
	}
	var registered struct{ ID, InternalID, Role int }
	require.NoError(t, db.Table("users").Select("id, internal_id, role").Where("username = ?", "index-repair").Scan(&registered).Error)
	assert.GreaterOrEqual(t, int64(registered.ID), model.UserIDMin)
	assert.LessOrEqual(t, int64(registered.ID), model.UserIDMax)
	assert.Equal(t, 1, registered.InternalID)
	assert.Equal(t, common.RoleCommonUser, registered.Role)
	assert.False(t, common.VerifyCodeWithKey(email, code, common.EmailVerificationPurpose))
}
