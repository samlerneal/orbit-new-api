package controller

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"io"
	"net/http"
	"regexp"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/constant"
	"github.com/QuantumNous/new-api/service"
	"github.com/gin-gonic/gin"
)

var imageTaskDevicePattern = regexp.MustCompile(`^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$`)

// Reject a stale studio client before funding or relay. Only the in-process
// task dispatcher carries this context; a client header cannot forge it.
func RequireImageStudioTask() gin.HandlerFunc {
	return func(c *gin.Context) {
		if service.ImageTasks != nil && !service.IsImageTaskContext(c.Request.Context()) {
			c.AbortWithStatusJSON(http.StatusConflict, gin.H{"error": gin.H{"code": "IMAGE_STUDIO_REFRESH_REQUIRED", "message": "Refresh the image studio before generating another image."}})
			return
		}
		c.Next()
	}
}

func imageTaskIdentity(c *gin.Context) (int, string, bool) {
	actor, device := c.GetInt("id"), c.GetHeader("X-Image-Studio-Device")
	if actor <= 0 || c.GetBool("use_access_token") || !imageTaskDevicePattern.MatchString(device) {
		imageTaskError(c, service.ErrImageTaskInvalid)
		return 0, "", false
	}
	if service.ImageTasks == nil {
		imageTaskError(c, service.ErrImageTaskBusy)
		return 0, "", false
	}
	c.Header("Cache-Control", "no-store, private")
	return actor, device, true
}

func imageTaskError(c *gin.Context, err error) {
	status, code := http.StatusServiceUnavailable, "IMAGE_TASK_UNAVAILABLE"
	switch {
	case errors.Is(err, service.ErrImageTaskInvalid):
		status, code = http.StatusBadRequest, "IMAGE_TASK_INVALID"
	case errors.Is(err, service.ErrImageTaskConflict):
		status, code = http.StatusConflict, "IMAGE_TASK_CONFLICT"
	case errors.Is(err, service.ErrImageTaskNotFound):
		status, code = http.StatusNotFound, "IMAGE_TASK_NOT_FOUND"
	case errors.Is(err, service.ErrImageTaskGone):
		status, code = http.StatusGone, "IMAGE_TASK_RESULT_UNAVAILABLE"
	case errors.Is(err, service.ErrImageTaskBusy):
		status, code = http.StatusTooManyRequests, "IMAGE_TASK_BUSY"
	}
	c.AbortWithStatusJSON(status, gin.H{"error": gin.H{"code": code, "message": "Image task could not be completed."}})
}

func imageTaskView(task service.ImageTask) gin.H {
	return gin.H{"id": task.ID, "state": task.State, "has_result": task.HasResult, "expires_at": task.ExpiresAt, "request_id": task.RequestID, "protocol": task.Protocol}
}

// The internal dispatch runs the existing authentication, funding, distributor,
// validator and settlement path. It never makes a loopback network request and
// never rebuilds the caller's identity from untrusted body fields.
func SubmitImageStudioTask(dispatch http.Handler, edit bool) gin.HandlerFunc {
	return func(c *gin.Context) {
		actor, device, ok := imageTaskIdentity(c)
		if !ok {
			return
		}
		if c.GetHeader("X-Image-Studio-Protocol") != "2" {
			c.AbortWithStatusJSON(http.StatusConflict, gin.H{"error": gin.H{"code": "IMAGE_STUDIO_REFRESH_REQUIRED", "message": "Refresh the image studio before generating another image."}})
			return
		}
		body, err := io.ReadAll(http.MaxBytesReader(c.Writer, c.Request.Body, constant.ImageStudioRequestMaxBytes))
		if err != nil {
			imageTaskError(c, service.ErrImageTaskInvalid)
			return
		}
		request := c.Request.Clone(context.WithoutCancel(c.Request.Context()))
		request.URL.Path, request.URL.RawPath, request.URL.RawQuery = "/pg/images/generations", "", ""
		if edit {
			request.URL.Path = "/pg/images/edits"
		}
		request.RequestURI = request.URL.Path
		request.Header = c.Request.Header.Clone()
		digest := sha256.New()
		digest.Write([]byte(request.URL.Path + "\n" + request.Header.Get("X-Image-Studio-Funding-Revision") + "\n" + request.Header.Get("Content-Type") + "\n"))
		digest.Write(body)
		fingerprint := hex.EncodeToString(digest.Sum(nil))
		task, err := service.ImageTasks.StartDelivery(c.Request.Context(), actor, device, c.GetHeader("X-Image-Task-Id"), fingerprint, func(ctx context.Context) error {
			request = request.Clone(ctx)
			request.Body = io.NopCloser(bytes.NewReader(body))
			request.ContentLength = int64(len(body))
			writer := &imageTaskResponseWriter{header: make(http.Header), status: http.StatusOK}
			dispatch.ServeHTTP(writer, request)
			if writer.status != http.StatusOK {
				return errors.New("image task relay failed")
			}
			return nil
		})
		if err != nil {
			imageTaskError(c, err)
			return
		}
		c.JSON(http.StatusAccepted, imageTaskView(task))
	}
}

// The image has already been validated and persisted by the relay hook. Do not
// keep a second copy of the response or any upstream error details in memory.
type imageTaskResponseWriter struct {
	header http.Header
	status int
}

func (writer *imageTaskResponseWriter) Header() http.Header            { return writer.header }
func (writer *imageTaskResponseWriter) WriteHeader(status int)         { writer.status = status }
func (writer *imageTaskResponseWriter) Write(data []byte) (int, error) { return len(data), nil }
func (writer *imageTaskResponseWriter) Flush()                         {}

func GetImageStudioTask(c *gin.Context) {
	actor, device, ok := imageTaskIdentity(c)
	if !ok {
		return
	}
	task, err := service.ImageTasks.Get(actor, device, c.Param("id"))
	if err != nil {
		imageTaskError(c, err)
		return
	}
	c.JSON(http.StatusOK, imageTaskView(task))
}

func ReconcileImageStudioTask(c *gin.Context) {
	actor, device, ok := imageTaskIdentity(c)
	if !ok {
		return
	}
	task, err := service.ImageTasks.Reconcile(actor, device, c.Param("id"))
	if err != nil {
		imageTaskError(c, err)
		return
	}
	c.JSON(http.StatusOK, imageTaskView(task))
}

func GetImageStudioTaskResult(c *gin.Context) {
	actor, device, ok := imageTaskIdentity(c)
	if !ok {
		return
	}
	data, err := service.ImageTasks.Result(actor, device, c.Param("id"))
	if err != nil {
		imageTaskError(c, err)
		return
	}
	task, err := service.ImageTasks.Get(actor, device, c.Param("id"))
	if err != nil {
		imageTaskError(c, err)
		return
	}
	if !task.HasResult || (task.State != "ready" && task.State != "uncertain") {
		imageTaskError(c, service.ErrImageTaskGone)
		return
	}
	c.Header(common.RequestIdKey, task.RequestID)
	c.Header("X-Content-Type-Options", "nosniff")
	c.Data(http.StatusOK, gin.MIMEJSON, data)
}

func AcknowledgeImageStudioTask(c *gin.Context) {
	actor, device, ok := imageTaskIdentity(c)
	if !ok {
		return
	}
	if c.GetHeader("X-Image-Studio-Protocol") == "2" {
		var body struct {
			DeliveryToken string `json:"delivery_token"`
		}
		if err := common.DecodeJson(http.MaxBytesReader(c.Writer, c.Request.Body, 1024), &body); err != nil {
			imageTaskError(c, service.ErrImageTaskInvalid)
			return
		}
		task, err := service.ImageTasks.AcknowledgeDelivery(actor, device, c.Param("id"), body.DeliveryToken)
		if err != nil {
			if task.State == "cancelled" || task.State == "received" {
				c.JSON(http.StatusConflict, imageTaskView(task))
				return
			}
			imageTaskError(c, err)
			return
		}
		c.JSON(http.StatusOK, imageTaskView(task))
		return
	}
	if err := service.ImageTasks.Acknowledge(actor, device, c.Param("id")); err != nil {
		imageTaskError(c, err)
		return
	}
	c.Status(http.StatusNoContent)
}

func RenewImageStudioTaskLease(c *gin.Context) {
	actor, device, ok := imageTaskIdentity(c)
	if !ok {
		return
	}
	if c.GetHeader("X-Image-Studio-Protocol") != "2" {
		imageTaskError(c, service.ErrImageTaskConflict)
		return
	}
	task, err := service.ImageTasks.RenewLease(actor, device, c.Param("id"))
	if err != nil {
		imageTaskError(c, err)
		return
	}
	c.JSON(http.StatusOK, imageTaskView(task))
}

func CancelImageStudioTask(c *gin.Context) {
	actor, device, ok := imageTaskIdentity(c)
	if !ok {
		return
	}
	if c.GetHeader("X-Image-Studio-Protocol") != "2" {
		imageTaskError(c, service.ErrImageTaskConflict)
		return
	}
	task, err := service.ImageTasks.CancelDelivery(actor, device, c.Param("id"))
	if err != nil {
		imageTaskError(c, err)
		return
	}
	c.JSON(http.StatusOK, imageTaskView(task))
}
