package model

import (
	"errors"
	"fmt"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/QuantumNous/new-api/common"
	"github.com/glebarez/sqlite"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"gorm.io/gorm"
)

func imageTaskBillingFixture(t *testing.T) {
	t.Helper()
	priorDB, priorLog, priorRedis := DB, LOG_DB, common.RedisEnabled
	priorExport, priorConsumeLog := common.DataExportEnabled, common.LogConsumeEnabled
	common.RedisEnabled = false
	common.DataExportEnabled, common.LogConsumeEnabled = true, true
	var err error
	DB, err = gorm.Open(sqlite.Open(filepath.Join(t.TempDir(), "funds.db")), &gorm.Config{})
	require.NoError(t, err)
	LOG_DB, err = gorm.Open(sqlite.Open(filepath.Join(t.TempDir(), "logs.db")), &gorm.Config{})
	require.NoError(t, err)
	db, logs := DB, LOG_DB
	t.Cleanup(func() {
		sqlDB, _ := db.DB()
		_ = sqlDB.Close()
		sqlLog, _ := logs.DB()
		_ = sqlLog.Close()
		DB, LOG_DB, common.RedisEnabled = priorDB, priorLog, priorRedis
		common.DataExportEnabled, common.LogConsumeEnabled = priorExport, priorConsumeLog
	})
	sqlDB, err := DB.DB()
	require.NoError(t, err)
	sqlDB.SetMaxOpenConns(1)
	require.NoError(t, DB.AutoMigrate(&ImageTaskBilling{}, &User{}, &Token{}, &Channel{}, &BonusBalance{}, &UserSubscription{}, &SubscriptionPlan{}, &QuotaData{}))
	require.NoError(t, LOG_DB.AutoMigrate(&Log{}, &ImageTaskLogReceipt{}))
	require.NoError(t, DB.Session(&gorm.Session{SkipHooks: true}).Create(&User{Id: 101, Username: "payer", AffCode: "payer", Quota: 1000}).Error)
	require.NoError(t, DB.Session(&gorm.Session{SkipHooks: true}).Create(&User{Id: 202, Username: "actor", AffCode: "actor", Quota: 1000}).Error)
	require.NoError(t, DB.Create(&Token{Id: 10, UserId: 101, Key: "fixture-key-never-persisted", RemainQuota: 1000, ExpiredTime: -1, Status: common.TokenStatusEnabled}).Error)
	require.NoError(t, DB.Create(&Channel{Id: 7, Name: "fixture"}).Error)
}

func newImageTaskReservation(t *testing.T, id, pref string, tokenID, quota int) *ImageTaskBilling {
	t.Helper()
	_, err := CreateImageTaskBilling(id, 202, strings.Repeat("a", 64), time.Now().Add(time.Minute).Unix())
	require.NoError(t, err)
	record, err := ReserveImageTaskBilling(ImageTaskReserve{TaskID: id, UserID: 101, TokenID: tokenID, Preference: pref, Quota: quota})
	require.NoError(t, err)
	return record
}

func stageImageTaskFixture(t *testing.T, id string, quota int) {
	t.Helper()
	require.NoError(t, StageImageTaskBilling(id, strings.Repeat("b", 64), Log{UserId: 101, Quota: quota, ChannelId: 7, Type: LogTypeConsume, ModelName: "gpt-image-2", RequestId: id, Other: "{}"}))
}

func TestImageTaskWalletAndForeignKeyDeliveryExactlyOnce(t *testing.T) {
	imageTaskBillingFixture(t)
	newImageTaskReservation(t, "delivery", "wallet_only", 10, 100)
	stageImageTaskFixture(t, "delivery", 120)
	for i := 0; i < 2; i++ {
		record, err := FinishImageTaskBilling("delivery", strings.Repeat("b", 64), true, time.Now().Unix())
		require.NoError(t, err)
		assert.Equal(t, "received", record.State)
	}
	_, err := FinishImageTaskBilling("delivery", "", false, time.Now().Unix())
	require.NoError(t, err)
	require.NoError(t, FlushImageTaskConsumeLogs())
	require.NoError(t, FlushImageTaskConsumeLogs())
	var payer, actor User
	var token Token
	var channel Channel
	require.NoError(t, DB.First(&payer, 101).Error)
	require.NoError(t, DB.First(&actor, 202).Error)
	require.NoError(t, DB.First(&token, 10).Error)
	require.NoError(t, DB.First(&channel, 7).Error)
	assert.Equal(t, 880, payer.Quota)
	assert.Equal(t, 120, payer.UsedQuota)
	assert.Equal(t, 1, payer.RequestCount)
	assert.Equal(t, 1000, actor.Quota)
	assert.Zero(t, actor.UsedQuota)
	assert.Equal(t, 880, token.RemainQuota)
	assert.Equal(t, 120, token.UsedQuota)
	assert.EqualValues(t, 120, channel.UsedQuota)
	var count int64
	require.NoError(t, LOG_DB.Model(&Log{}).Count(&count).Error)
	assert.EqualValues(t, 1, count)
	var usage QuotaData
	require.NoError(t, DB.First(&usage).Error)
	assert.Equal(t, 1, usage.Count)
	assert.Equal(t, 120, usage.Quota)
	var record ImageTaskBilling
	require.NoError(t, DB.First(&record, "task_id = ?", "delivery").Error)
	encoded, err := common.Marshal(record)
	require.NoError(t, err)
	assert.NotContains(t, string(encoded), token.Key)
}

func TestImageTaskConsumptionLoggingAndExportSwitches(t *testing.T) {
	for _, scenario := range []struct {
		name        string
		log, export bool
		logs, usage int64
	}{
		{"logging_disabled", false, true, 0, 0},
		{"export_disabled", true, false, 1, 0},
		{"both_enabled", true, true, 1, 1},
	} {
		t.Run(scenario.name, func(t *testing.T) {
			imageTaskBillingFixture(t)
			common.LogConsumeEnabled, common.DataExportEnabled = scenario.log, scenario.export
			newImageTaskReservation(t, "switches", "wallet_only", 10, 100)
			stageImageTaskFixture(t, "switches", 100)
			for i := 0; i < 2; i++ {
				_, err := FinishImageTaskBilling("switches", strings.Repeat("b", 64), true, time.Now().Unix())
				require.NoError(t, err)
				require.NoError(t, FlushImageTaskConsumeLogs())
			}
			var logs, usage int64
			require.NoError(t, LOG_DB.Model(&Log{}).Count(&logs).Error)
			require.NoError(t, DB.Model(&QuotaData{}).Count(&usage).Error)
			assert.Equal(t, scenario.logs, logs)
			assert.Equal(t, scenario.usage, usage)
			var payer User
			require.NoError(t, DB.First(&payer, 101).Error)
			assert.Equal(t, 900, payer.Quota)
			assert.Equal(t, 1, payer.RequestCount)
		})
	}
}

func TestImageTaskUsageCoexistsWithPublicAPICacheWithoutDoubleCounting(t *testing.T) {
	imageTaskBillingFixture(t)
	CacheQuotaDataLock.Lock()
	previousCache := CacheQuotaData
	CacheQuotaData = make(map[string]*QuotaData)
	CacheQuotaDataLock.Unlock()
	t.Cleanup(func() {
		CacheQuotaDataLock.Lock()
		CacheQuotaData = previousCache
		CacheQuotaDataLock.Unlock()
	})
	now := time.Now().Unix()
	params := QuotaDataLogParams{UserID: 101, Username: "payer", ModelName: "gpt-image-2", Quota: 80, CreatedAt: now, UseGroup: "default", TokenID: 10, ChannelID: 7, NodeName: common.NodeName}
	LogQuotaData(params)
	newImageTaskReservation(t, "mixed-statistics", "wallet_only", 10, 100)
	require.NoError(t, StageImageTaskBilling("mixed-statistics", strings.Repeat("b", 64), Log{UserId: 101, Username: "payer", CreatedAt: now, Quota: 100, ChannelId: 7, TokenId: 10, Group: "default", Type: LogTypeConsume, ModelName: "gpt-image-2"}))
	start := make(chan struct{})
	finished := make(chan error, 1)
	go func() {
		<-start
		_, err := FinishImageTaskBilling("mixed-statistics", strings.Repeat("b", 64), true, now)
		finished <- err
	}()
	close(start)
	SaveQuotaDataCache()
	require.NoError(t, <-finished)
	// A later public request and a repeated receipt still target one dimension.
	LogQuotaData(params)
	SaveQuotaDataCache()
	_, err := FinishImageTaskBilling("mixed-statistics", strings.Repeat("b", 64), true, now)
	require.NoError(t, err)
	SaveQuotaDataCache()
	var rows []QuotaData
	require.NoError(t, DB.Find(&rows).Error)
	require.Len(t, rows, 1)
	assert.Equal(t, 3, rows[0].Count)
	assert.Equal(t, 260, rows[0].Quota)
	// Old duplicate dimensions are retained, but each new increment is added
	// only once rather than to every matching legacy row.
	duplicate := rows[0]
	duplicate.Id, duplicate.Count, duplicate.Quota = 0, 2, 40
	require.NoError(t, DB.Create(&duplicate).Error)
	LogQuotaData(params)
	SaveQuotaDataCache()
	require.NoError(t, DB.Find(&rows).Error)
	require.Len(t, rows, 2)
	assert.Equal(t, 380, rows[0].Quota+rows[1].Quota)
	assert.Equal(t, 6, rows[0].Count+rows[1].Count)
	// A transient database failure retains the original cached increment;
	// replay after recovery commits it once.
	LogQuotaData(params)
	callback := "image-task-statistics-failure"
	require.NoError(t, DB.Callback().Update().Before("gorm:update").Register(callback, func(tx *gorm.DB) {
		if tx.Statement.Table == "quota_data" {
			tx.AddError(errors.New("injected statistics failure"))
		}
	}))
	SaveQuotaDataCache()
	require.NoError(t, DB.Callback().Update().Remove(callback))
	SaveQuotaDataCache()
	SaveQuotaDataCache()
	require.NoError(t, DB.Find(&rows).Error)
	require.Len(t, rows, 2)
	assert.Equal(t, 460, rows[0].Quota+rows[1].Quota)
	assert.Equal(t, 7, rows[0].Count+rows[1].Count)
}

func TestImageTaskCancelRestoresOriginalBonusAndKeyNotActorsWallet(t *testing.T) {
	imageTaskBillingFixture(t)
	bonus := BonusBalance{UserId: 101, AmountTotal: 60, Status: BonusBalanceStatusActive, ExpiresAt: time.Now().Add(time.Hour).Unix()}
	require.NoError(t, DB.Create(&bonus).Error)
	record := newImageTaskReservation(t, "cancel", "wallet_only", 10, 100)
	assert.EqualValues(t, 60, record.BonusQuota)
	assert.EqualValues(t, 40, record.WalletQuota)
	// The original bonus expires while work runs. Refund must not extend it.
	require.NoError(t, DB.Model(&bonus).Update("expires_at", int64(1)).Error)
	for i := 0; i < 2; i++ {
		_, err := FinishImageTaskBilling("cancel", "", false, time.Now().Unix())
		require.NoError(t, err)
	}
	var payer User
	var token Token
	require.NoError(t, DB.First(&payer, 101).Error)
	require.NoError(t, DB.First(&token, 10).Error)
	require.NoError(t, DB.First(&bonus, bonus.Id).Error)
	assert.Equal(t, 1000, payer.Quota)
	assert.Equal(t, 1000, token.RemainQuota)
	assert.Zero(t, token.UsedQuota)
	assert.Zero(t, bonus.AmountUsed)
	assert.EqualValues(t, 1, bonus.ExpiresAt)
	assert.ErrorIs(t, StageImageTaskBilling("cancel", strings.Repeat("b", 64), Log{UserId: 101, Quota: 100}), ErrImageDeliveryClosed)
	_, err := ReserveImageTaskBilling(ImageTaskReserve{TaskID: "cancel", UserID: 101, TokenID: 10, Quota: 100})
	assert.ErrorIs(t, err, ErrImageDeliveryClosed)
}

func TestImageTaskFundingPreferenceAndSubscriptionPeriodRefund(t *testing.T) {
	for _, pref := range []string{"wallet_only", "wallet_first", "subscription_only", "subscription_first"} {
		t.Run(pref, func(t *testing.T) {
			imageTaskBillingFixture(t)
			plan := SubscriptionPlan{Title: "fixture", QuotaResetPeriod: SubscriptionResetNever}
			require.NoError(t, DB.Create(&plan).Error)
			sub := UserSubscription{UserId: 101, PlanId: plan.Id, Status: "active", AmountTotal: 500, AmountUsed: 20, EndTime: time.Now().Add(time.Hour).Unix(), LastResetTime: 1, AllowWalletOverflow: true}
			require.NoError(t, DB.Create(&sub).Error)
			record := newImageTaskReservation(t, "subscription", pref, 10, 100)
			if strings.HasPrefix(pref, "wallet") {
				assert.Equal(t, "wallet", record.Funding)
			} else {
				assert.Equal(t, "subscription", record.Funding)
				// Another request has used 75 units in a newly reset period.
				require.NoError(t, DB.Model(&sub).Updates(map[string]interface{}{"last_reset_time": 2, "amount_used": 75}).Error)
			}
			_, err := FinishImageTaskBilling("subscription", "", false, time.Now().Unix())
			require.NoError(t, err)
			require.NoError(t, DB.First(&sub, sub.Id).Error)
			if record.Funding == "subscription" {
				assert.EqualValues(t, 75, sub.AmountUsed)
			} else {
				assert.EqualValues(t, 20, sub.AmountUsed)
			}
		})
	}
}

func TestImageTaskSubscriptionOverflowAndQuotaValidation(t *testing.T) {
	imageTaskBillingFixture(t)
	plan := SubscriptionPlan{Title: "fixture", QuotaResetPeriod: SubscriptionResetNever}
	require.NoError(t, DB.Create(&plan).Error)
	sub := UserSubscription{UserId: 101, PlanId: plan.Id, Status: "active", AmountTotal: 10, AmountUsed: 10, EndTime: time.Now().Add(time.Hour).Unix(), AllowWalletOverflow: false}
	require.NoError(t, DB.Create(&sub).Error)
	_, err := CreateImageTaskBilling("strict", 202, strings.Repeat("a", 64), time.Now().Add(time.Minute).Unix())
	require.NoError(t, err)
	_, err = ReserveImageTaskBilling(ImageTaskReserve{TaskID: "strict", UserID: 101, TokenID: 10, Preference: "subscription_first", Quota: 100})
	assert.ErrorIs(t, err, ErrImageDeliveryQuota)
	require.NoError(t, DB.Model(&sub).Update("allow_wallet_overflow", true).Error)
	record, err := ReserveImageTaskBilling(ImageTaskReserve{TaskID: "strict", UserID: 101, TokenID: 10, Preference: "subscription_first", Quota: 100})
	require.NoError(t, err)
	assert.Equal(t, "wallet", record.Funding)
	_, err = ReserveImageTaskBilling(ImageTaskReserve{TaskID: "invalid", UserID: 101, Quota: -1})
	assert.ErrorIs(t, err, ErrImageDeliveryQuota)
	assert.ErrorIs(t, StageImageTaskBilling("strict", strings.Repeat("b", 64), Log{UserId: 101, Quota: -1}), ErrImageDeliveryProof)
}

func TestImageTaskReceiptCancelRaceHasSingleDurableWinner(t *testing.T) {
	imageTaskBillingFixture(t)
	newImageTaskReservation(t, "race", "wallet_only", 10, 100)
	stageImageTaskFixture(t, "race", 100)
	start := make(chan struct{})
	var wg sync.WaitGroup
	wg.Add(2)
	go func() {
		defer wg.Done()
		<-start
		_, _ = FinishImageTaskBilling("race", strings.Repeat("b", 64), true, time.Now().Unix())
	}()
	go func() { defer wg.Done(); <-start; _, _ = FinishImageTaskBilling("race", "", false, time.Now().Unix()) }()
	close(start)
	wg.Wait()
	record, err := GetImageTaskBilling("race", 202, strings.Repeat("a", 64))
	require.NoError(t, err)
	_, err = FinishImageTaskBilling("race", "", false, time.Now().Unix())
	require.NoError(t, err)
	var payer User
	var token Token
	require.NoError(t, DB.First(&payer, 101).Error)
	require.NoError(t, DB.First(&token, 10).Error)
	want := 1000
	if record.State == "received" {
		want = 900
	}
	assert.Contains(t, []string{"received", "cancelled"}, record.State)
	assert.Equal(t, want, payer.Quota)
	assert.Equal(t, want, token.RemainQuota)
}

func TestImageTaskCrashRecoveryAndLogOutboxAreIdempotent(t *testing.T) {
	imageTaskBillingFixture(t)
	for _, id := range []string{"pending", "ready", "delivered"} {
		newImageTaskReservation(t, id, "wallet_only", 10, 100)
	}
	stageImageTaskFixture(t, "ready", 100)
	stageImageTaskFixture(t, "delivered", 100)
	_, err := FinishImageTaskBilling("delivered", strings.Repeat("b", 64), true, time.Now().Unix())
	require.NoError(t, err)
	// Simulate a committed log DB transaction with a lost primary DB checkpoint.
	require.NoError(t, FlushImageTaskConsumeLogs())
	require.NoError(t, DB.Model(&ImageTaskBilling{}).Where("task_id = ?", "delivered").Update("log_written", false).Error)
	require.NoError(t, RecoverImageTaskBilling())
	require.NoError(t, RecoverImageTaskBilling())
	var payer User
	var token Token
	require.NoError(t, DB.First(&payer, 101).Error)
	require.NoError(t, DB.First(&token, 10).Error)
	assert.Equal(t, 900, payer.Quota)
	assert.Equal(t, 900, token.RemainQuota)
	assert.Equal(t, 1, payer.RequestCount)
	var count int64
	require.NoError(t, LOG_DB.Model(&Log{}).Count(&count).Error)
	assert.EqualValues(t, 1, count)
}

func TestImageTaskPersistenceFailureRollsBackAllFundsAndRetries(t *testing.T) {
	imageTaskBillingFixture(t)
	newImageTaskReservation(t, "rollback", "wallet_only", 10, 100)
	stageImageTaskFixture(t, "rollback", 120)
	callback := "image-task-test-failure"
	require.NoError(t, DB.Callback().Update().Before("gorm:update").Register(callback, func(tx *gorm.DB) {
		if tx.Statement.Table == "image_task_billings" {
			tx.AddError(errors.New("injected ledger failure"))
		}
	}))
	_, err := FinishImageTaskBilling("rollback", strings.Repeat("b", 64), true, time.Now().Unix())
	require.Error(t, err)
	var payer User
	var token Token
	require.NoError(t, DB.First(&payer, 101).Error)
	require.NoError(t, DB.First(&token, 10).Error)
	assert.Equal(t, 900, payer.Quota)
	assert.Equal(t, 900, token.RemainQuota)
	assert.Zero(t, payer.RequestCount)
	require.NoError(t, DB.Callback().Update().Remove(callback))
	_, err = FinishImageTaskBilling("rollback", "", false, time.Now().Unix())
	require.NoError(t, err)
	require.NoError(t, DB.First(&payer, 101).Error)
	assert.Equal(t, 1000, payer.Quota)
}

func TestImageTaskMissingCancelSealsLateReservationAndLeaseCannotRevive(t *testing.T) {
	imageTaskBillingFixture(t)
	_, err := CreateImageTaskBilling("tombstone", 202, strings.Repeat("a", 64), time.Now().Unix())
	require.NoError(t, err)
	_, err = FinishImageTaskBilling("tombstone", "", false, time.Now().Unix())
	require.NoError(t, err)
	_, err = ReserveImageTaskBilling(ImageTaskReserve{TaskID: "tombstone", UserID: 101, Quota: 100})
	assert.ErrorIs(t, err, ErrImageDeliveryClosed)
	assert.ErrorIs(t, RenewImageTaskLease("tombstone", 202, strings.Repeat("a", 64), time.Now().Unix(), time.Now().Add(time.Minute).Unix()), ErrImageDeliveryClosed)
	_, err = CreateImageTaskBilling("tombstone", 203, strings.Repeat("a", 64), time.Now().Add(time.Minute).Unix())
	assert.Error(t, err)
	for i, quota := range []int{0, 50} {
		id := fmt.Sprintf("expired-%d", i)
		newImageTaskReservation(t, id, "wallet_only", 0, quota)
		stageImageTaskFixture(t, id, quota)
		_, err = FinishImageTaskBilling(id, strings.Repeat("b", 64), true, time.Now().Add(time.Hour).Unix())
		assert.ErrorIs(t, err, ErrImageDeliveryClosed)
	}
}

func TestImageTaskLogTransactionFailureDoesNotUndoDeliveredPayment(t *testing.T) {
	imageTaskBillingFixture(t)
	newImageTaskReservation(t, "log-failure", "wallet_only", 10, 100)
	stageImageTaskFixture(t, "log-failure", 100)
	_, err := FinishImageTaskBilling("log-failure", strings.Repeat("b", 64), true, time.Now().Unix())
	require.NoError(t, err)
	name := "image-task-log-failure"
	require.NoError(t, LOG_DB.Callback().Create().Before("gorm:create").Register(name, func(tx *gorm.DB) {
		if tx.Statement.Table == "logs" {
			tx.AddError(errors.New("injected log DB failure"))
		}
	}))
	require.Error(t, FlushImageTaskConsumeLogs())
	var receipts int64
	require.NoError(t, LOG_DB.Model(&ImageTaskLogReceipt{}).Count(&receipts).Error)
	assert.Zero(t, receipts, "receipt insert must roll back with failed consume log")
	record, err := FinishImageTaskBilling("log-failure", "", false, time.Now().Unix())
	require.NoError(t, err)
	assert.Equal(t, "received", record.State)
	require.NoError(t, LOG_DB.Callback().Create().Remove(name))
	require.NoError(t, FlushImageTaskConsumeLogs())
	require.NoError(t, FlushImageTaskConsumeLogs())
	var payer User
	require.NoError(t, DB.First(&payer, 101).Error)
	assert.Equal(t, 900, payer.Quota)
	assert.Equal(t, 1, payer.RequestCount)
	var count int64
	require.NoError(t, LOG_DB.Model(&Log{}).Count(&count).Error)
	assert.EqualValues(t, 1, count)
}

func TestImageTaskReservationTokenFailureRollsBackWalletAndBonus(t *testing.T) {
	imageTaskBillingFixture(t)
	bonus := BonusBalance{UserId: 101, AmountTotal: 60, Status: BonusBalanceStatusActive, ExpiresAt: time.Now().Add(time.Hour).Unix()}
	require.NoError(t, DB.Create(&bonus).Error)
	require.NoError(t, DB.Model(&Token{}).Where("id = ?", 10).Update("remain_quota", 50).Error)
	_, err := CreateImageTaskBilling("atomic-reserve", 202, strings.Repeat("a", 64), time.Now().Add(time.Minute).Unix())
	require.NoError(t, err)
	_, err = ReserveImageTaskBilling(ImageTaskReserve{TaskID: "atomic-reserve", UserID: 101, TokenID: 10, Preference: "wallet_only", Quota: 100})
	assert.ErrorIs(t, err, ErrImageDeliveryQuota)
	var payer User
	require.NoError(t, DB.First(&payer, 101).Error)
	require.NoError(t, DB.First(&bonus, bonus.Id).Error)
	assert.Equal(t, 1000, payer.Quota)
	assert.Zero(t, bonus.AmountUsed)
	record, err := GetImageTaskBilling("atomic-reserve", 202, strings.Repeat("a", 64))
	require.NoError(t, err)
	assert.Empty(t, record.Funding)
	assert.Zero(t, record.Reserved)
}
