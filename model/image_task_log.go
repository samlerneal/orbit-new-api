package model

import (
	"github.com/QuantumNous/new-api/common"
	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

// The receipt and consumption log commit together in LOG_DB. This permits a
// retry after a crash between the independent log and billing DB commits.
type ImageTaskLogReceipt struct {
	TaskID string `gorm:"primaryKey;type:varchar(64)"`
}

func FlushImageTaskConsumeLogs() error {
	var records []ImageTaskBilling
	if err := DB.Where("state = ? AND log_written = ?", "received", false).Order("created_at asc").Limit(100).Find(&records).Error; err != nil {
		return err
	}
	for _, record := range records {
		var log Log
		if err := common.UnmarshalJsonStr(record.LogJSON, &log); err != nil {
			return err
		}
		if err := LOG_DB.Transaction(func(tx *gorm.DB) error {
			result := tx.Clauses(clause.OnConflict{DoNothing: true}).Create(&ImageTaskLogReceipt{TaskID: record.TaskID})
			if result.Error != nil {
				return result.Error
			}
			if result.RowsAffected == 0 {
				return nil
			}
			return tx.Create(&log).Error
		}); err != nil {
			return err
		}
		if err := DB.Model(&ImageTaskBilling{}).Where("task_id = ? AND state = ?", record.TaskID, "received").Update("log_written", true).Error; err != nil {
			return err
		}
	}
	return nil
}
