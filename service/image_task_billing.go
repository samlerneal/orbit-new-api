package service

import (
	"context"
	"errors"
	"net/http"
	"time"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/logger"
	"github.com/QuantumNous/new-api/model"
	relaycommon "github.com/QuantumNous/new-api/relay/common"
	"github.com/QuantumNous/new-api/types"
	"github.com/gin-gonic/gin"
)

type imageTaskDeliveryKey struct{}
type imageTaskDelivery struct {
	id    string
	store *ImageTaskStore
}

func IsImageTaskDeliveryContext(ctx context.Context) bool {
	if ctx == nil {
		return false
	}
	_, ok := ctx.Value(imageTaskDeliveryKey{}).(imageTaskDelivery)
	return ok
}

func isImageTaskDelivery(c *gin.Context) bool {
	return c != nil && c.Request != nil && IsImageTaskDeliveryContext(c.Request.Context())
}

type imageTaskBillingSession struct {
	id       string
	reserved int
}

func (s *imageTaskBillingSession) GetPreConsumedQuota() int { return s.reserved }
func (s *imageTaskBillingSession) NeedsRefund() bool        { return true }
func (s *imageTaskBillingSession) Settle(int) error {
	return errors.New("image task requires delivery receipt")
}
func (s *imageTaskBillingSession) Reserve(target int) error {
	if target <= s.reserved {
		return nil
	}
	return errors.New("image task reservation cannot change")
}
func (s *imageTaskBillingSession) Refund(c *gin.Context) {
	if _, err := model.FinishImageTaskBilling(s.id, "", false, time.Now().Unix()); err != nil {
		logger.LogError(c, "image task refund deferred to durable recovery")
	}
}

func preConsumeImageTask(c *gin.Context, quota int, info *relaycommon.RelayInfo) *types.NewAPIError {
	delivery := c.Request.Context().Value(imageTaskDeliveryKey{}).(imageTaskDelivery)
	tokenID := info.TokenId
	if info.IsPlayground {
		tokenID = 0
	}
	record, err := model.ReserveImageTaskBilling(model.ImageTaskReserve{TaskID: delivery.id, UserID: info.UserId, TokenID: tokenID, Preference: info.UserSetting.BillingPreference, Quota: quota})
	if err != nil {
		status := http.StatusServiceUnavailable
		code := types.ErrorCodeQueryDataError
		if errors.Is(err, model.ErrImageDeliveryQuota) {
			status, code = http.StatusForbidden, types.ErrorCodeInsufficientUserQuota
		}
		return types.NewErrorWithStatusCode(errors.New("image task funding unavailable"), code, status, types.ErrOptionWithSkipRetry())
	}
	info.FinalPreConsumedQuota, info.BillingSource = record.Reserved, record.Funding
	if record.Funding == BillingSourceSubscription {
		info.SubscriptionId, info.SubscriptionPreConsumed = record.SubscriptionID, int64(record.Reserved)
		info.SubscriptionAmountTotal, info.SubscriptionAmountUsedAfterPreConsume = record.SubscriptionTotal, record.SubscriptionUsed
		info.SubscriptionPlanId, info.SubscriptionPlanTitle = record.SubscriptionPlanID, record.SubscriptionPlanTitle
	}
	info.Billing = &imageTaskBillingSession{id: delivery.id, reserved: record.Reserved}
	return nil
}

func stageImageTaskConsumption(c *gin.Context, info *relaycommon.RelayInfo, params model.RecordConsumeLogParams) error {
	delivery := c.Request.Context().Value(imageTaskDeliveryKey{}).(imageTaskDelivery)
	delivery.store.mu.Lock()
	task, found := delivery.store.tasks[delivery.id]
	delivery.store.mu.Unlock()
	if !found {
		return ErrImageTaskNotFound
	}
	other, err := common.Marshal(params.Other)
	if err != nil {
		return err
	}
	log := model.Log{UserId: info.UserId, Username: c.GetString("username"), CreatedAt: time.Now().Unix(), Type: model.LogTypeConsume,
		Content: params.Content, PromptTokens: params.PromptTokens, CompletionTokens: params.CompletionTokens,
		TokenName: params.TokenName, ModelName: params.ModelName, Quota: params.Quota, ChannelId: params.ChannelId,
		TokenId: params.TokenId, UseTime: params.UseTimeSeconds, IsStream: params.IsStream, Group: params.Group,
		RequestId: info.RequestId, UpstreamRequestId: c.GetString(common.UpstreamRequestIdKey), Other: string(other)}
	if info.UserSetting.RecordIpLog {
		log.Ip = c.ClientIP()
	}
	return model.StageImageTaskBilling(delivery.id, task.ProofHash, log)
}
