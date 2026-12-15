package service

import (
	"errors"
	"os"
	"path/filepath"
	"strconv"
	"time"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/model"
)

// All callers hold store.mu. The database, not the encrypted spool, decides
// whether a result can still be delivered and whether cancellation won.
func (store *ImageTaskStore) deliveryState(task ImageTask) (ImageTask, error) {
	record, err := model.GetImageTaskBilling(task.ID, task.ActorID, task.DeviceHash)
	if err != nil {
		return task, err
	}
	if (record.State == "pending" || record.State == "ready") && record.LeaseUntil <= store.now().Unix() {
		if cancel := store.cancels[task.ID]; cancel != nil {
			cancel()
		}
		record, err = model.FinishImageTaskBilling(task.ID, "", false, store.now().Unix())
		if err != nil {
			return task, err
		}
	}
	task.ExpiresAt = record.LeaseUntil
	if record.State == "received" || record.State == "cancelled" {
		task.State, task.HasResult = record.State, false
		if cancel := store.cancels[task.ID]; cancel != nil {
			cancel()
		}
		_ = os.Remove(filepath.Join(store.directory, task.ID+".image"))
	}
	store.tasks[task.ID] = task
	return task, nil
}

func (store *ImageTaskStore) RenewLease(actor int, device, id string) (ImageTask, error) {
	store.mu.Lock()
	defer store.mu.Unlock()
	task, err := store.task(actor, device, id)
	if err != nil {
		return task, err
	}
	if task.Protocol != 2 {
		return task, ErrImageTaskConflict
	}
	task, err = store.deliveryState(task)
	if err != nil {
		return task, err
	}
	if task.State == "received" || task.State == "cancelled" {
		return task, nil
	}
	if err = model.RenewImageTaskLease(id, actor, task.DeviceHash, store.now().Unix(), store.now().Add(ImageTaskLease).Unix()); err != nil {
		return task, err
	}
	task.ExpiresAt = store.now().Add(ImageTaskLease).Unix()
	store.tasks[id] = task
	return task, nil
}

func (store *ImageTaskStore) CancelDelivery(actor int, device, id string) (ImageTask, error) {
	store.mu.Lock()
	defer store.mu.Unlock()
	if actor <= 0 || device == "" || !imageTaskIDPattern.MatchString(id) {
		return ImageTask{}, ErrImageTaskInvalid
	}
	task, found := store.tasks[id]
	if found {
		var err error
		task, err = store.task(actor, device, id)
		if err != nil {
			return task, err
		}
		// Legacy tasks were charged before delivery. Do not fabricate a refund
		// or discard their original, already-paid retrieval contract.
		if task.Protocol != 2 {
			return task, ErrImageTaskConflict
		}
	} else {
		stamp, _ := strconv.ParseInt(id[:13], 10, 64)
		if age := store.now().Sub(time.UnixMilli(stamp)); age < -time.Minute || age > ImageTaskRetention+7*24*time.Hour {
			return ImageTask{}, ErrImageTaskInvalid
		}
		if len(store.tasks) >= imageTaskMaxRecords {
			return ImageTask{}, ErrImageTaskBusy
		}
		task = ImageTask{ID: id, Protocol: 2, ActorID: actor, DeviceHash: imageTaskHash(device), CreatedAt: store.now().Unix()}
		if _, err := model.CreateImageTaskBilling(id, actor, task.DeviceHash, store.now().Unix()); err != nil {
			return task, err
		}
	}
	if cancel := store.cancels[id]; cancel != nil {
		cancel()
	}
	record, err := model.FinishImageTaskBilling(id, "", false, store.now().Unix())
	if err != nil {
		return task, err
	}
	task.State, task.HasResult, task.ExpiresAt = record.State, false, record.LeaseUntil
	store.tasks[id] = task
	if err = store.writeTask(task); err != nil {
		common.SysError("image task cancellation metadata awaits repair")
	}
	if err = os.Remove(filepath.Join(store.directory, id+".image")); err != nil && !os.IsNotExist(err) {
		common.SysError("image task cancelled result cleanup awaits retry")
	}
	return task, nil
}

func (store *ImageTaskStore) AcknowledgeDelivery(actor int, device, id, proof string) (ImageTask, error) {
	store.mu.Lock()
	defer store.mu.Unlock()
	task, err := store.task(actor, device, id)
	if err != nil {
		return task, err
	}
	if task.Protocol != 2 || len(proof) != 64 {
		return task, ErrImageTaskConflict
	}
	task, err = store.deliveryState(task)
	if err != nil {
		return task, err
	}
	if task.State == "cancelled" {
		return task, ErrImageTaskConflict
	}
	record, err := model.FinishImageTaskBilling(id, imageTaskHash(proof), true, store.now().Unix())
	if err != nil {
		if errors.Is(err, model.ErrImageDeliveryClosed) || errors.Is(err, model.ErrImageDeliveryProof) {
			return task, ErrImageTaskConflict
		}
		return task, err
	}
	task.State, task.HasResult = record.State, false
	store.tasks[id] = task
	if err = store.writeTask(task); err != nil {
		common.SysError("image task receipt metadata awaits repair")
	}
	if err = os.Remove(filepath.Join(store.directory, id+".image")); err != nil && !os.IsNotExist(err) {
		common.SysError("image task received result cleanup awaits retry")
	}
	if err = model.FlushImageTaskConsumeLogs(); err != nil {
		common.SysError("image task consume log awaits durable recovery")
	}
	return task, nil
}
