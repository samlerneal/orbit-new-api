package model

import (
	"crypto/subtle"
	"errors"
	"time"

	"github.com/QuantumNous/new-api/common"
	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

var (
	ErrImageDeliveryClosed = errors.New("image delivery is closed")
	ErrImageDeliveryProof  = errors.New("image delivery proof is invalid")
	ErrImageDeliveryQuota  = errors.New("image delivery funding is insufficient")
)

// ImageTaskBilling is the protocol-2 authority. It contains neither request
// content nor credentials. Every money movement and terminal transition uses
// the same transaction; a spool-file write is never evidence of payment.
type ImageTaskBilling struct {
	TaskID                string `gorm:"primaryKey;type:varchar(64)"`
	ActorID               int    `gorm:"index"`
	DeviceHash            string `gorm:"type:varchar(64)"`
	State                 string `gorm:"type:varchar(24);index;index:idx_image_delivery_outbox,priority:1"`
	LeaseUntil            int64  `gorm:"type:bigint;index"`
	CreatedAt             int64  `gorm:"type:bigint"`
	UpdatedAt             int64  `gorm:"type:bigint"`
	UserID                int
	TokenID               int
	Funding               string `gorm:"type:varchar(24)"`
	Reserved              int
	Actual                int
	WalletQuota           int64  `gorm:"type:bigint"`
	BonusQuota            int64  `gorm:"type:bigint"`
	AllocationsJSON       string `gorm:"type:text"`
	SubscriptionID        int
	SubscriptionReset     int64 `gorm:"type:bigint"`
	SubscriptionTotal     int64 `gorm:"type:bigint"`
	SubscriptionUsed      int64 `gorm:"type:bigint"`
	SubscriptionPlanID    int
	SubscriptionPlanTitle string `gorm:"type:varchar(255)"`
	ProofHash             string `gorm:"type:varchar(64)"`
	LogJSON               string `gorm:"type:text"`
	LogWritten            bool   `gorm:"index:idx_image_delivery_outbox,priority:2"`
}

type ImageTaskReserve struct {
	TaskID     string
	UserID     int
	TokenID    int // zero means the studio's own-account playground, not an API key
	Preference string
	Quota      int
}

func CreateImageTaskBilling(taskID string, actor int, deviceHash string, leaseUntil int64) (*ImageTaskBilling, error) {
	if taskID == "" || len(taskID) > 64 || actor <= 0 || len(deviceHash) != 64 {
		return nil, ErrImageDeliveryClosed
	}
	now := common.GetTimestamp()
	record := ImageTaskBilling{TaskID: taskID, ActorID: actor, DeviceHash: deviceHash, State: "pending", LeaseUntil: leaseUntil, CreatedAt: now, UpdatedAt: now}
	if err := DB.Clauses(clause.OnConflict{DoNothing: true}).Create(&record).Error; err != nil {
		return nil, err
	}
	return GetImageTaskBilling(taskID, actor, deviceHash)
}

func GetImageTaskBilling(taskID string, actor int, deviceHash string) (*ImageTaskBilling, error) {
	var record ImageTaskBilling
	err := DB.Where("task_id = ? AND actor_id = ? AND device_hash = ?", taskID, actor, deviceHash).First(&record).Error
	return &record, err
}

func RenewImageTaskLease(taskID string, actor int, deviceHash string, now, until int64) error {
	result := DB.Model(&ImageTaskBilling{}).Where("task_id = ? AND actor_id = ? AND device_hash = ? AND state IN ? AND lease_until > ?", taskID, actor, deviceHash, []string{"pending", "ready"}, now).
		Updates(map[string]interface{}{"lease_until": until, "updated_at": now})
	if result.Error != nil {
		return result.Error
	}
	if result.RowsAffected != 1 {
		return ErrImageDeliveryClosed
	}
	return nil
}

// reserveImageTaskSubscriptionTx uses the same active-plan ordering, reset
// policy and quota as the ordinary billing session. It does not alter preference.
func reserveImageTaskSubscriptionTx(tx *gorm.DB, record *ImageTaskBilling, subscriptions []UserSubscription, amount int) error {
	if amount <= 0 {
		amount = 1
	}
	for _, candidate := range subscriptions {
		sub := candidate
		plan, err := getSubscriptionPlanByIdTx(tx, sub.PlanId)
		if err != nil {
			return err
		}
		if err = maybeResetUserSubscriptionWithPlanTx(tx, &sub, plan, common.GetTimestamp()); err != nil {
			return err
		}
		if sub.AmountTotal > 0 && sub.AmountTotal-sub.AmountUsed < int64(amount) {
			continue
		}
		sub.AmountUsed += int64(amount)
		if err = tx.Save(&sub).Error; err != nil {
			return err
		}
		record.Funding, record.Reserved = "subscription", amount
		record.SubscriptionID, record.SubscriptionReset = sub.Id, sub.LastResetTime
		record.SubscriptionTotal, record.SubscriptionUsed = sub.AmountTotal, sub.AmountUsed
		record.SubscriptionPlanID, record.SubscriptionPlanTitle = plan.Id, plan.Title
		return nil
	}
	return ErrImageDeliveryQuota
}

func ReserveImageTaskBilling(input ImageTaskReserve) (*ImageTaskBilling, error) {
	if input.UserID <= 0 || input.Quota < 0 || input.Quota > common.MaxQuota {
		return nil, ErrImageDeliveryQuota
	}
	var record ImageTaskBilling
	err := DB.Transaction(func(tx *gorm.DB) error {
		if err := lockForUpdate(tx).Where("task_id = ?", input.TaskID).First(&record).Error; err != nil {
			return err
		}
		if record.State != "pending" || record.LeaseUntil <= common.GetTimestamp() {
			return ErrImageDeliveryClosed
		}
		if record.Funding != "" {
			if record.UserID != input.UserID || record.TokenID != input.TokenID {
				return ErrImageDeliveryClosed
			}
			return nil
		}
		var user User
		if err := lockForUpdate(tx).Select("id", "quota").Where("id = ?", input.UserID).First(&user).Error; err != nil {
			return err
		}
		record.UserID, record.TokenID = input.UserID, input.TokenID
		var bonus int64
		if err := tx.Model(&BonusBalance{}).Where("user_id = ? AND status = ? AND expires_at > ? AND amount_total > amount_used", input.UserID, BonusBalanceStatusActive, common.GetTimestamp()).Select("COALESCE(SUM(amount_total - amount_used), 0)").Scan(&bonus).Error; err != nil {
			return err
		}
		walletAvailable := int64(user.Quota)+bonus >= int64(input.Quota) && (input.Quota == 0 || int64(user.Quota)+bonus > 0)
		pref := common.NormalizeBillingPreference(input.Preference)
		var subscriptions []UserSubscription
		if pref != "wallet_only" {
			if err := lockForUpdate(tx).Where("user_id = ? AND status = ? AND end_time > ?", input.UserID, "active", common.GetTimestamp()).Order("end_time asc, id asc").Find(&subscriptions).Error; err != nil {
				return err
			}
		}
		useWallet := pref == "wallet_only" || (pref == "wallet_first" && walletAvailable) || (pref == "subscription_first" && len(subscriptions) == 0)
		if !useWallet {
			err := reserveImageTaskSubscriptionTx(tx, &record, subscriptions, input.Quota)
			if err != nil {
				if !errors.Is(err, ErrImageDeliveryQuota) {
					return err
				}
				allowOverflow := pref == "subscription_first"
				for _, sub := range subscriptions {
					if !sub.AllowWalletOverflow {
						allowOverflow = false
					}
				}
				if !allowOverflow {
					return err
				}
				useWallet = true
			}
		}
		if useWallet {
			if !walletAvailable {
				return ErrImageDeliveryQuota
			}
			wallet := WalletConsumeRecord{UserId: input.UserID}
			if _, err := consumeWalletTx(tx, &wallet, int64(input.Quota)); err != nil {
				return err
			}
			record.Funding, record.Reserved = "wallet", input.Quota
			record.WalletQuota, record.BonusQuota, record.AllocationsJSON = wallet.WalletQuota, wallet.BonusQuota, wallet.AllocationsJson
		}
		if record.TokenID > 0 {
			var token Token
			if err := lockForUpdate(tx).Where("id = ? AND user_id = ?", record.TokenID, record.UserID).First(&token).Error; err != nil {
				return err
			}
			if token.Status != common.TokenStatusEnabled || (token.ExpiredTime != -1 && token.ExpiredTime < common.GetTimestamp()) || (!token.UnlimitedQuota && token.RemainQuota < record.Reserved) {
				return ErrImageDeliveryQuota
			}
			if err := tx.Model(&token).Updates(map[string]interface{}{"remain_quota": gorm.Expr("remain_quota - ?", record.Reserved), "used_quota": gorm.Expr("used_quota + ?", record.Reserved), "accessed_time": common.GetTimestamp()}).Error; err != nil {
				return err
			}
		}
		record.UpdatedAt = common.GetTimestamp()
		return tx.Save(&record).Error
	})
	if err == nil {
		invalidateImageTaskFundingCaches(record)
	}
	return &record, err
}

// StageImageTaskBilling does not charge or write consumption logs. Only a
// recipient holding the proof delivered with the actual result may commit it.
func StageImageTaskBilling(taskID, proofHash string, log Log) error {
	if log.Quota < 0 || log.Quota > common.MaxQuota || len(proofHash) != 64 {
		return ErrImageDeliveryProof
	}
	encoded, err := common.Marshal(log)
	if err != nil {
		return err
	}
	return DB.Transaction(func(tx *gorm.DB) error {
		var record ImageTaskBilling
		if err := lockForUpdate(tx).Where("task_id = ?", taskID).First(&record).Error; err != nil {
			return err
		}
		if record.State == "ready" && record.ProofHash == proofHash {
			return nil
		}
		if record.State != "pending" || record.Funding == "" || record.UserID != log.UserId || record.LeaseUntil <= common.GetTimestamp() {
			return ErrImageDeliveryClosed
		}
		record.State, record.Actual, record.ProofHash, record.LogJSON = "ready", log.Quota, proofHash, string(encoded)
		record.LogWritten = !common.LogConsumeEnabled
		record.UpdatedAt = common.GetTimestamp()
		return tx.Save(&record).Error
	})
}

func invalidateImageTaskFundingCaches(record ImageTaskBilling) {
	if !common.RedisEnabled {
		return
	}
	if record.UserID > 0 {
		_ = InvalidateUserCache(record.UserID)
	}
	if record.TokenID > 0 {
		var token Token
		if DB.Unscoped().Select("key").Where("id = ?", record.TokenID).First(&token).Error == nil {
			_ = cacheDeleteToken(token.Key)
		}
	}
}

// FinishImageTaskBilling is the single durable arbiter for receipt, cancel,
// timeout and restart. A delivered row can never be refunded by a late cancel.
func FinishImageTaskBilling(taskID, proofHash string, deliver bool, now int64) (*ImageTaskBilling, error) {
	var record ImageTaskBilling
	err := DB.Transaction(func(tx *gorm.DB) error {
		if err := lockForUpdate(tx).Where("task_id = ?", taskID).First(&record).Error; err != nil {
			return err
		}
		if record.State == "received" {
			if deliver && (len(proofHash) != 64 || subtle.ConstantTimeCompare([]byte(record.ProofHash), []byte(proofHash)) != 1) {
				return ErrImageDeliveryProof
			}
			return nil
		}
		if record.State == "cancelled" {
			return nil
		}
		// Match reservation's lock order: task, payer, subscription/bonus, token.
		// Different actors may share one payer, so actor admission alone does
		// not prevent a reservation racing another task's receipt/refund.
		if record.UserID > 0 {
			var user User
			if err := lockForUpdate(tx.Unscoped()).Select("id").Where("id = ?", record.UserID).First(&user).Error; err != nil {
				return err
			}
		}
		actual := 0
		if deliver {
			if record.State != "ready" || record.LeaseUntil <= now {
				return ErrImageDeliveryClosed
			}
			if len(proofHash) != 64 || subtle.ConstantTimeCompare([]byte(record.ProofHash), []byte(proofHash)) != 1 {
				return ErrImageDeliveryProof
			}
			actual = record.Actual
		}
		delta := actual - record.Reserved
		if record.Funding == "wallet" && delta != 0 {
			wallet := WalletConsumeRecord{UserId: record.UserID, WalletQuota: record.WalletQuota, BonusQuota: record.BonusQuota, AllocationsJson: record.AllocationsJSON}
			var err error
			if delta > 0 {
				_, err = consumeWalletTx(tx, &wallet, int64(delta))
			} else {
				_, err = restoreWalletTx(tx, &wallet, int64(-delta))
			}
			if err != nil {
				return err
			}
			record.WalletQuota, record.BonusQuota, record.AllocationsJSON = wallet.WalletQuota, wallet.BonusQuota, wallet.AllocationsJson
		} else if record.Funding == "subscription" && delta != 0 {
			var sub UserSubscription
			if err := lockForUpdate(tx).Where("id = ? AND user_id = ?", record.SubscriptionID, record.UserID).First(&sub).Error; err != nil {
				return err
			}
			// A reset has already released the previous period's reservation.
			// Never subtract it from a new period (or create a negative amount).
			if sub.LastResetTime == record.SubscriptionReset {
				if sub.AmountUsed+int64(delta) < 0 || (delta > 0 && sub.AmountTotal > 0 && sub.AmountUsed+int64(delta) > sub.AmountTotal) {
					return ErrImageDeliveryQuota
				}
				sub.AmountUsed += int64(delta)
				if err := tx.Save(&sub).Error; err != nil {
					return err
				}
			} else if deliver && delta > 0 {
				return ErrImageDeliveryClosed
			}
		}
		if record.TokenID > 0 && delta != 0 {
			var token Token
			if err := lockForUpdate(tx.Unscoped()).Where("id = ? AND user_id = ?", record.TokenID, record.UserID).First(&token).Error; err != nil {
				return err
			}
			if delta > 0 && !token.UnlimitedQuota && token.RemainQuota < delta {
				return ErrImageDeliveryQuota
			}
			if err := tx.Unscoped().Model(&token).Updates(map[string]interface{}{"remain_quota": gorm.Expr("remain_quota - ?", delta), "used_quota": gorm.Expr("used_quota + ?", delta)}).Error; err != nil {
				return err
			}
		}
		record.State, record.UpdatedAt = "cancelled", now
		if deliver {
			var log Log
			if err := common.UnmarshalJsonStr(record.LogJSON, &log); err != nil {
				return err
			}
			if err := tx.Model(&User{}).Where("id = ?", record.UserID).Updates(map[string]interface{}{"used_quota": gorm.Expr("used_quota + ?", actual), "request_count": gorm.Expr("request_count + 1")}).Error; err != nil {
				return err
			}
			if err := tx.Model(&Channel{}).Where("id = ?", log.ChannelId).Update("used_quota", gorm.Expr("used_quota + ?", actual)).Error; err != nil {
				return err
			}
			if !record.LogWritten && common.DataExportEnabled {
				if err := recordQuotaDataTx(tx, &QuotaData{UserID: log.UserId, Username: log.Username, ModelName: log.ModelName, CreatedAt: log.CreatedAt - log.CreatedAt%3600,
					UseGroup: log.Group, TokenID: log.TokenId, ChannelID: log.ChannelId, NodeName: common.NodeName,
					Count: 1, Quota: log.Quota, TokenUsed: log.PromptTokens + log.CompletionTokens}); err != nil {
					return err
				}
			}
			record.State = "received"
		} else {
			record.LogJSON, record.ProofHash = "", ""
		}
		return tx.Save(&record).Error
	})
	if err == nil {
		invalidateImageTaskFundingCaches(record)
	}
	return &record, err
}

// RecoverImageTaskBilling is called after acquiring the spool's exclusive lock.
// No pre-restart attempt can resume generation or deliver a buffered result.
func RecoverImageTaskBilling() error {
	var records []ImageTaskBilling
	if err := DB.Where("state IN ?", []string{"pending", "ready"}).Find(&records).Error; err != nil {
		return err
	}
	for _, record := range records {
		if _, err := FinishImageTaskBilling(record.TaskID, "", false, time.Now().Unix()); err != nil {
			return err
		}
	}
	return FlushImageTaskConsumeLogs()
}
