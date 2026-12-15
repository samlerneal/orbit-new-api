package service

import (
	"context"
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/model"
)

const ImageTaskRetention = 72 * time.Hour
const ImageTaskTimeout = 10 * time.Minute
const ImageTaskLease = 45 * time.Second
const imageTaskMaxResultBytes = 30 * 1024 * 1024
const imageTaskMaxStoreBytes = 1024 * 1024 * 1024
const imageTaskMaxRecords = 50000

var (
	ErrImageTaskInvalid  = errors.New("invalid image task")
	ErrImageTaskConflict = errors.New("image task input changed")
	ErrImageTaskBusy     = errors.New("image task capacity unavailable")
	ErrImageTaskNotFound = errors.New("image task not found")
	ErrImageTaskGone     = errors.New("image task result unavailable")
	ImageTasks           *ImageTaskStore
	imageTaskIDPattern   = regexp.MustCompile(`^[0-9]{13}-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$`)
)

// Only delivery metadata is stored here. Prompts, references and credentials
// stay in the bounded, in-flight request and are not persisted with the task.
type ImageTask struct {
	Protocol   int    `json:"protocol,omitempty"`
	ProofHash  string `json:"proof_hash,omitempty"`
	ID         string `json:"id"`
	ActorID    int    `json:"actor_id"`
	DeviceHash string `json:"device_hash"`
	InputHash  string `json:"input_hash"`
	State      string `json:"state"`
	RequestID  string `json:"request_id,omitempty"`
	CreatedAt  int64  `json:"created_at"`
	ExpiresAt  int64  `json:"expires_at"`
	HasResult  bool   `json:"has_result"`
}

type imageTaskPersistKey struct{}
type imageTaskPersist func(context.Context, []byte) error

func IsImageTaskContext(ctx context.Context) bool {
	_, ok := ctx.Value(imageTaskPersistKey{}).(imageTaskPersist)
	return ok
}

// PersistImageTaskResult is called after image validation and BEFORE successful
// relay settlement. A failed durable write must use the existing refund path.
func PersistImageTaskResult(ctx context.Context, data []byte) error {
	if persist, ok := ctx.Value(imageTaskPersistKey{}).(imageTaskPersist); ok {
		return persist(ctx, data)
	}
	return nil
}

// ImageTaskStore is a single-writer durable spool, not a permanent image gallery.
// An OS lock rejects a second process using this directory. Horizontal replicas
// must not enable separate spools: admission limits and recovery are node-local.
type ImageTaskStore struct {
	mu        sync.Mutex
	directory string
	aead      cipher.AEAD
	lock      *os.File
	tasks     map[string]ImageTask
	active    map[int]bool
	cancels   map[string]context.CancelFunc
	workers   sync.WaitGroup
	closing   bool
	closeOnce sync.Once
	now       func() time.Time
}

func imageTaskHash(value string) string {
	digest := sha256.Sum256([]byte(value))
	return hex.EncodeToString(digest[:])
}

func OpenImageTaskStore(directory string) (*ImageTaskStore, error) {
	if !filepath.IsAbs(directory) {
		return nil, ErrImageTaskInvalid
	}
	if err := os.MkdirAll(directory, 0700); err != nil {
		return nil, err
	}
	info, err := os.Lstat(directory)
	if err != nil || !info.IsDir() || info.Mode().Perm()&0077 != 0 {
		return nil, ErrImageTaskInvalid
	}
	lock, err := os.OpenFile(filepath.Join(directory, ".lock"), os.O_CREATE|os.O_RDWR, 0600)
	if err != nil {
		return nil, err
	}
	if err = syscall.Flock(int(lock.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		lock.Close()
		return nil, err
	}
	ok := false
	defer func() {
		if !ok {
			lock.Close()
		}
	}()
	keyPath := filepath.Join(directory, ".key")
	key, err := os.ReadFile(keyPath)
	if os.IsNotExist(err) {
		entries, readErr := os.ReadDir(directory)
		if readErr != nil || len(entries) != 1 {
			return nil, errors.New("image task encryption key missing")
		}
		key = make([]byte, 32)
		if _, err = rand.Read(key); err != nil {
			return nil, err
		}
		if err = writeImageTaskFile(keyPath, key); err != nil {
			return nil, err
		}
	} else if err != nil {
		return nil, err
	}
	keyInfo, err := os.Lstat(keyPath)
	if err != nil || !keyInfo.Mode().IsRegular() || keyInfo.Mode().Perm()&0077 != 0 || len(key) != 32 {
		return nil, ErrImageTaskInvalid
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, err
	}
	aead, err := cipher.NewGCM(block)
	if err != nil {
		return nil, err
	}
	store := &ImageTaskStore{directory: directory, aead: aead, lock: lock, tasks: map[string]ImageTask{}, active: map[int]bool{}, cancels: map[string]context.CancelFunc{}, now: time.Now}
	if model.DB != nil && model.DB.Migrator().HasTable(&model.ImageTaskBilling{}) {
		if err = model.RecoverImageTaskBilling(); err != nil {
			return nil, err
		}
	}
	entries, err := os.ReadDir(directory)
	if err != nil {
		return nil, err
	}
	for _, entry := range entries {
		if !strings.HasSuffix(entry.Name(), ".json") {
			continue
		}
		data, err := os.ReadFile(filepath.Join(directory, entry.Name()))
		if err != nil {
			return nil, err
		}
		var task ImageTask
		if err = common.Unmarshal(data, &task); err != nil || !imageTaskIDPattern.MatchString(task.ID) || entry.Name() != task.ID+".json" || task.ActorID <= 0 {
			return nil, ErrImageTaskInvalid
		}
		if task.Protocol == 2 {
			record, readErr := model.GetImageTaskBilling(task.ID, task.ActorID, task.DeviceHash)
			if readErr != nil {
				return nil, readErr
			}
			task.State, task.HasResult = record.State, false
			if err = store.writeTask(task); err != nil {
				return nil, err
			}
		} else if task.State == "running" {
			// No paid request is automatically retried after process loss. If a
			// result was durably written before settlement, it remains claimable.
			task.State = "uncertain"
			if err = store.writeTask(task); err != nil {
				return nil, err
			}
		}
		store.tasks[task.ID] = task
	}
	if err = store.Cleanup(); err != nil {
		return nil, err
	}
	ok = true
	return store, nil
}

func writeImageTaskFile(path string, data []byte) error {
	file, err := os.CreateTemp(filepath.Dir(path), ".pending-")
	if err != nil {
		return err
	}
	defer os.Remove(file.Name())
	if _, err = file.Write(data); err == nil {
		err = file.Sync()
	}
	closeErr := file.Close()
	if err != nil {
		return err
	}
	if closeErr != nil {
		return closeErr
	}
	if err = os.Rename(file.Name(), path); err != nil {
		return err
	}
	dir, err := os.Open(filepath.Dir(path))
	if err != nil {
		return err
	}
	defer dir.Close()
	return dir.Sync()
}

func (store *ImageTaskStore) writeTask(task ImageTask) error {
	data, err := common.Marshal(task)
	if err != nil {
		return err
	}
	return writeImageTaskFile(filepath.Join(store.directory, task.ID+".json"), data)
}

func (store *ImageTaskStore) Start(parent context.Context, actor int, device, id, input string, run func(context.Context) error) (ImageTask, error) {
	return store.start(parent, actor, device, id, input, 0, run)
}

func (store *ImageTaskStore) StartDelivery(parent context.Context, actor int, device, id, input string, run func(context.Context) error) (ImageTask, error) {
	return store.start(parent, actor, device, id, input, 2, run)
}

func (store *ImageTaskStore) start(parent context.Context, actor int, device, id, input string, protocol int, run func(context.Context) error) (ImageTask, error) {
	store.mu.Lock()
	defer store.mu.Unlock()
	if actor <= 0 || device == "" || !imageTaskIDPattern.MatchString(id) {
		return ImageTask{}, ErrImageTaskInvalid
	}
	deviceHash, inputHash := imageTaskHash(device), imageTaskHash(input)
	if task, found := store.tasks[id]; found {
		if task.ActorID != actor || task.DeviceHash != deviceHash {
			return ImageTask{}, ErrImageTaskNotFound
		}
		if task.State == "not_started" || task.State == "cancelled" {
			return task, nil
		}
		if task.InputHash != inputHash {
			return ImageTask{}, ErrImageTaskConflict
		}
		return task, nil
	}
	stamp, _ := strconv.ParseInt(id[:13], 10, 64)
	if age := store.now().Sub(time.UnixMilli(stamp)); age > 5*time.Minute || age < -time.Minute || run == nil {
		return ImageTask{}, ErrImageTaskInvalid
	}
	if store.closing || store.active[actor] || len(store.active) >= 2 || len(store.tasks) >= imageTaskMaxRecords {
		return ImageTask{}, ErrImageTaskBusy
	}
	entries, err := os.ReadDir(store.directory)
	if err != nil {
		return ImageTask{}, err
	}
	var bytes int64
	for _, entry := range entries {
		info, err := entry.Info()
		if err != nil {
			return ImageTask{}, err
		}
		bytes += info.Size()
	}
	if bytes+int64((len(store.active)+1)*imageTaskMaxResultBytes) > imageTaskMaxStoreBytes {
		return ImageTask{}, ErrImageTaskBusy
	}
	task := ImageTask{ID: id, ActorID: actor, DeviceHash: deviceHash, InputHash: inputHash, State: "running", CreatedAt: store.now().Unix(), ExpiresAt: store.now().Add(ImageTaskRetention).Unix()}
	task.Protocol = protocol
	if protocol == 2 {
		record, createErr := model.CreateImageTaskBilling(id, actor, deviceHash, store.now().Add(ImageTaskLease).Unix())
		if createErr != nil {
			return ImageTask{}, createErr
		}
		if record.State != "pending" || record.Funding != "" {
			return ImageTask{ID: id, Protocol: 2, State: record.State}, nil
		}
		task.ExpiresAt = record.LeaseUntil
	}
	if err = store.writeTask(task); err != nil {
		return ImageTask{}, err
	}
	store.tasks[id] = task
	store.active[actor] = true
	store.workers.Add(1)
	workerCtx, cancel := context.WithCancel(context.WithoutCancel(parent))
	store.cancels[id] = cancel
	go store.execute(workerCtx, task, run)
	return task, nil
}

func (store *ImageTaskStore) execute(parent context.Context, task ImageTask, run func(context.Context) error) {
	ctx, cancel := context.WithTimeout(parent, ImageTaskTimeout)
	defer cancel()
	defer store.workers.Done()
	failed := true
	defer func() {
		panicked := recover() != nil
		if panicked {
			failed = true
		}
		store.mu.Lock()
		defer store.mu.Unlock()
		task = store.tasks[task.ID]
		if task.Protocol == 2 {
			record, err := model.GetImageTaskBilling(task.ID, task.ActorID, task.DeviceHash)
			if err == nil && !failed && task.HasResult && record.State == "ready" && record.LeaseUntil > store.now().Unix() {
				task.State, task.ExpiresAt = "ready", record.LeaseUntil
			} else {
				record, err = model.FinishImageTaskBilling(task.ID, "", false, store.now().Unix())
				if err == nil {
					task.State = record.State
				} else {
					task.State = "uncertain"
					common.SysError("image task cancellation awaits durable recovery")
				}
				task.HasResult = false
				_ = os.Remove(filepath.Join(store.directory, task.ID+".image"))
			}
		} else if !failed && task.HasResult {
			task.State = "ready"
		} else if task.HasResult || panicked || !failed {
			task.State = "uncertain"
		} else {
			task.State = "failed"
		}
		if err := store.writeTask(task); err != nil {
			common.SysError("image task completion metadata could not be persisted")
		}
		store.tasks[task.ID] = task
		delete(store.active, task.ActorID)
		if workerCancel := store.cancels[task.ID]; workerCancel != nil {
			workerCancel()
		}
		delete(store.cancels, task.ID)
	}()
	ctx = context.WithValue(ctx, imageTaskPersistKey{}, imageTaskPersist(func(ctx context.Context, data []byte) error {
		return store.persist(task.ID, ctx, data)
	}))
	if task.Protocol == 2 {
		ctx = context.WithValue(ctx, imageTaskDeliveryKey{}, imageTaskDelivery{id: task.ID, store: store})
	}
	failed = run(ctx) != nil
}

func (store *ImageTaskStore) persist(id string, ctx context.Context, data []byte) error {
	if len(data) == 0 || len(data) > imageTaskMaxResultBytes {
		return ErrImageTaskInvalid
	}
	// Do not retain upstream usage, revised prompts, URLs or provider metadata.
	var image struct {
		Data []struct {
			B64 string `json:"b64_json"`
		} `json:"data"`
		DeliveryToken string `json:"delivery_token,omitempty"`
	}
	if err := common.Unmarshal(data, &image); err != nil {
		return err
	}
	proofHash := ""
	if IsImageTaskDeliveryContext(ctx) {
		if len(image.Data) != 1 || image.Data[0].B64 == "" {
			return ErrImageTaskInvalid
		}
		proof := make([]byte, 32)
		if _, err := rand.Read(proof); err != nil {
			return err
		}
		image.DeliveryToken = hex.EncodeToString(proof)
		proofHash = imageTaskHash(image.DeliveryToken)
	}
	clean, err := common.Marshal(image)
	if err != nil {
		return err
	}
	nonce := make([]byte, store.aead.NonceSize())
	if _, err = rand.Read(nonce); err != nil {
		return err
	}
	encrypted := store.aead.Seal(nonce, nonce, clean, []byte(id))
	store.mu.Lock()
	defer store.mu.Unlock()
	task := store.tasks[id]
	if task.State != "running" || task.HasResult {
		return ErrImageTaskConflict
	}
	if task.Protocol == 2 {
		record, readErr := model.GetImageTaskBilling(id, task.ActorID, task.DeviceHash)
		if readErr != nil {
			return readErr
		}
		if record.State != "pending" || record.LeaseUntil <= store.now().Unix() {
			return ErrImageTaskGone
		}
		task.ProofHash, task.ExpiresAt = proofHash, record.LeaseUntil
	}
	if err = writeImageTaskFile(filepath.Join(store.directory, id+".image"), encrypted); err != nil {
		return err
	}
	task.HasResult = true
	if task.Protocol != 2 {
		task.ExpiresAt = store.now().Add(ImageTaskRetention).Unix()
	}
	task.RequestID, _ = ctx.Value(common.RequestIdKey).(string)
	if err = store.writeTask(task); err != nil {
		return err
	}
	store.tasks[id] = task
	return nil
}

func (store *ImageTaskStore) task(actor int, device, id string) (ImageTask, error) {
	task, found := store.tasks[id]
	if !found || task.ActorID != actor || task.DeviceHash != imageTaskHash(device) {
		return ImageTask{}, ErrImageTaskNotFound
	}
	return task, nil
}

func (store *ImageTaskStore) Get(actor int, device, id string) (ImageTask, error) {
	store.mu.Lock()
	defer store.mu.Unlock()
	task, err := store.task(actor, device, id)
	if err == nil && task.Protocol == 2 {
		return store.deliveryState(task)
	}
	if err == nil && task.ExpiresAt <= store.now().Unix() {
		task.State = "expired"
		task.HasResult = false
	}
	return task, err
}

// Reconcile seals an unaccepted identifier before the browser abandons it.
// A delayed submission with that identifier then cannot start a paid request.
// Existing tasks are only read; running work is never cancelled or repeated.
func (store *ImageTaskStore) Reconcile(actor int, device, id string) (ImageTask, error) {
	store.mu.Lock()
	defer store.mu.Unlock()
	if actor <= 0 || device == "" || !imageTaskIDPattern.MatchString(id) {
		return ImageTask{}, ErrImageTaskInvalid
	}
	if _, found := store.tasks[id]; found {
		return store.task(actor, device, id)
	}
	if store.closing || len(store.tasks) >= imageTaskMaxRecords {
		return ImageTask{}, ErrImageTaskBusy
	}
	stamp, _ := strconv.ParseInt(id[:13], 10, 64)
	if age := store.now().Sub(time.UnixMilli(stamp)); age < -time.Minute || age > ImageTaskRetention+7*24*time.Hour {
		return ImageTask{}, ErrImageTaskInvalid
	}
	task := ImageTask{ID: id, ActorID: actor, DeviceHash: imageTaskHash(device), State: "not_started", CreatedAt: store.now().Unix(), ExpiresAt: store.now().Add(ImageTaskRetention).Unix()}
	if err := store.writeTask(task); err != nil {
		return ImageTask{}, err
	}
	store.tasks[id] = task
	return task, nil
}

func (store *ImageTaskStore) Result(actor int, device, id string) ([]byte, error) {
	store.mu.Lock()
	defer store.mu.Unlock()
	task, err := store.task(actor, device, id)
	if err != nil {
		return nil, err
	}
	if task.Protocol == 2 {
		task, err = store.deliveryState(task)
		if err != nil {
			return nil, err
		}
	}
	if task.ExpiresAt <= store.now().Unix() || !task.HasResult || (task.State != "ready" && task.State != "uncertain") {
		return nil, ErrImageTaskGone
	}
	path := filepath.Join(store.directory, id+".image")
	info, err := os.Lstat(path)
	if err != nil {
		return nil, err
	}
	if !info.Mode().IsRegular() || info.Size() > imageTaskMaxResultBytes+1024 {
		return nil, ErrImageTaskInvalid
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	if len(data) < store.aead.NonceSize() || len(data) > imageTaskMaxResultBytes+1024 {
		return nil, ErrImageTaskInvalid
	}
	return store.aead.Open(nil, data[:store.aead.NonceSize()], data[store.aead.NonceSize():], []byte(id))
}

func (store *ImageTaskStore) Acknowledge(actor int, device, id string) error {
	store.mu.Lock()
	defer store.mu.Unlock()
	task, err := store.task(actor, device, id)
	if err != nil {
		return err
	}
	if task.Protocol == 2 {
		return ErrImageTaskConflict
	}
	if task.State == "received" {
		return nil
	}
	if task.State != "ready" && task.State != "uncertain" {
		return ErrImageTaskConflict
	}
	task.State, task.HasResult = "received", false
	if err = store.writeTask(task); err != nil {
		return err
	}
	store.tasks[id] = task
	err = os.Remove(filepath.Join(store.directory, id+".image"))
	if os.IsNotExist(err) {
		return nil
	}
	return err
}

func (store *ImageTaskStore) Cleanup() error {
	store.mu.Lock()
	err := store.cleanupFiles()
	store.mu.Unlock()
	if err != nil {
		return err
	}
	if model.DB != nil && model.DB.Migrator().HasTable(&model.ImageTaskBilling{}) {
		return model.FlushImageTaskConsumeLogs()
	}
	return nil
}

func (store *ImageTaskStore) cleanupFiles() error {
	for id, task := range store.tasks {
		if task.Protocol == 2 {
			var err error
			if task.State != "cancelled" && task.State != "received" {
				task, err = store.deliveryState(task)
				if err != nil {
					return err
				}
			}
			if task.State == "cancelled" || task.State == "received" {
				if err = os.Remove(filepath.Join(store.directory, id+".image")); err != nil && !os.IsNotExist(err) {
					return err
				}
			}
			// Ledger tombstones remain authoritative after spool metadata expiry.
			if task.CreatedAt+int64(7*24*time.Hour/time.Second) < store.now().Unix() && (task.State == "cancelled" || task.State == "received") {
				if err = os.Remove(filepath.Join(store.directory, id+".json")); err != nil && !os.IsNotExist(err) {
					return err
				}
				delete(store.tasks, id)
			}
			continue
		}
		if task.State == "running" || (task.State != "received" && task.ExpiresAt > store.now().Unix()) {
			continue
		}
		err := os.Remove(filepath.Join(store.directory, id+".image"))
		if err != nil && !os.IsNotExist(err) {
			return err
		}
		if task.ExpiresAt+int64(7*24*time.Hour/time.Second) < store.now().Unix() {
			if err = os.Remove(filepath.Join(store.directory, id+".json")); err != nil {
				return err
			}
			delete(store.tasks, id)
		}
	}
	// An interrupted atomic write can leave a temporary encrypted result. It
	// must obey retention too, even if its rename/metadata update never finished.
	entries, err := os.ReadDir(store.directory)
	if err != nil {
		return err
	}
	for _, entry := range entries {
		orphanImage := strings.HasSuffix(entry.Name(), ".image")
		if orphanImage {
			_, known := store.tasks[strings.TrimSuffix(entry.Name(), ".image")]
			orphanImage = !known
		}
		if !strings.HasPrefix(entry.Name(), ".pending-") && !orphanImage {
			continue
		}
		info, err := entry.Info()
		if err != nil {
			return err
		}
		if info.Mode().IsRegular() && !info.ModTime().Add(ImageTaskRetention).After(store.now()) {
			if err = os.Remove(filepath.Join(store.directory, entry.Name())); err != nil {
				return err
			}
		}
	}
	return nil
}

func (store *ImageTaskStore) Close(ctx context.Context) error {
	store.mu.Lock()
	store.closing = true
	store.mu.Unlock()
	done := make(chan struct{})
	go func() { store.workers.Wait(); close(done) }()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-done:
	}
	var err error
	store.closeOnce.Do(func() { err = store.lock.Close() })
	return err
}

func InitImageTasks() error {
	directory := os.Getenv("IMAGE_STUDIO_TASK_DIR")
	if directory == "" {
		return nil
	}
	if common.UsingLogDatabase(common.DatabaseTypeClickHouse) {
		return errors.New("image delivery billing requires a transactional log database")
	}
	if model.DB == nil || model.LOG_DB == nil || !model.DB.Migrator().HasTable(&model.ImageTaskBilling{}) || !model.LOG_DB.Migrator().HasTable(&model.ImageTaskLogReceipt{}) {
		return errors.New("image delivery billing migration is required")
	}
	store, err := OpenImageTaskStore(directory)
	if err != nil {
		return fmt.Errorf("initialize private image task storage: %w", err)
	}
	ImageTasks = store
	go func() {
		ticker := time.NewTicker(5 * time.Second)
		defer ticker.Stop()
		for range ticker.C {
			store.mu.Lock()
			closing := store.closing
			store.mu.Unlock()
			if closing {
				return
			}
			if err := store.Cleanup(); err != nil {
				common.SysError("image task retention cleanup failed")
			}
		}
	}()
	return nil
}
