// This forward-only repair adds the missing O-031 index. It never replays the
// historical identity migration or restores a database over live user data.
package main

import (
	"errors"
	"flag"
	"fmt"
	"os"
	"path/filepath"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/model"
	"github.com/glebarez/sqlite"
	"gorm.io/gorm"
	"gorm.io/gorm/logger"
)

func repair(databasePath, backupPath string) error {
	if !filepath.IsAbs(databasePath) || !filepath.IsAbs(backupPath) || filepath.Clean(databasePath) == filepath.Clean(backupPath) {
		return errors.New("distinct absolute database and backup paths are required")
	}
	info, err := os.Lstat(databasePath)
	if err != nil {
		return err
	}
	if !info.Mode().IsRegular() {
		return errors.New("database must be an existing regular file")
	}
	// The caller supplies a private backup directory. Never overwrite a backup.
	backup, err := os.OpenFile(backupPath, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if err != nil {
		return err
	}
	if err := backup.Close(); err != nil {
		return err
	}
	common.SetMainDatabaseType(common.DatabaseTypeSQLite)
	db, err := gorm.Open(sqlite.Open(databasePath), &gorm.Config{Logger: logger.Default.LogMode(logger.Silent)})
	if err != nil {
		return err
	}
	sqlDB, err := db.DB()
	if err != nil {
		return err
	}
	defer sqlDB.Close()
	sqlDB.SetMaxOpenConns(1)
	if err := db.Exec("PRAGMA busy_timeout = 3000").Error; err != nil {
		return err
	}
	// VACUUM INTO includes committed WAL contents and creates a consistent copy
	// without pausing the application or copying a live .db file on its own.
	if err := db.Exec("VACUUM INTO ?", backupPath).Error; err != nil {
		return fmt.Errorf("backup failed: %w", err)
	}
	backupDB, err := gorm.Open(sqlite.Open("file:"+backupPath+"?mode=ro"), &gorm.Config{Logger: logger.Default.LogMode(logger.Silent)})
	if err != nil {
		return err
	}
	backupSQL, err := backupDB.DB()
	if err != nil {
		return err
	}
	defer backupSQL.Close()
	var integrity string
	if err := backupDB.Raw("PRAGMA integrity_check").Scan(&integrity).Error; err != nil {
		return err
	}
	if integrity != "ok" {
		return errors.New("backup integrity check failed")
	}
	if err := model.RepairO031UserCreationIndex(db); err != nil {
		return err
	}
	var changedRows int64
	if err := db.Raw("SELECT total_changes()").Scan(&changedRows).Error; err != nil {
		return err
	}
	if changedRows != 0 {
		return errors.New("unexpected row changes during index-only repair")
	}
	fmt.Println("INDEX_REPAIR_OK backup_integrity=ok row_changes=0 identity_markers_unchanged=true")
	return nil
}

func main() {
	databasePath := flag.String("db", "", "existing SQLite database")
	backupPath := flag.String("backup", "", "new backup file in a private directory")
	flag.Parse()
	if flag.NArg() != 0 {
		fmt.Fprintln(os.Stderr, "unexpected positional arguments")
		os.Exit(2)
	}
	if err := repair(*databasePath, *backupPath); err != nil {
		fmt.Fprintln(os.Stderr, "INDEX_REPAIR_STOP:", err)
		os.Exit(1)
	}
}
