package middleware

import (
	"bytes"
	"errors"
	"image"
	_ "image/jpeg"
	_ "image/png"
	"io"
	"mime/multipart"
	"net/http"
	"net/textproto"
	"strconv"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/constant"
	"github.com/QuantumNous/new-api/service"
	"github.com/gin-gonic/gin"
	_ "golang.org/x/image/webp"
)

const imageStudioReferenceMaxBytes = constant.ImageStudioReferenceMaxBytes
const imageStudioReferenceMaxEdge = 4096

// Parse bounded references in order, in memory. Never trust client filenames,
// MIME types or pricing parameters, and never fetch client-supplied URLs.
func normalizeImageStudioEdit(c *gin.Context) error {
	c.Request.Body = http.MaxBytesReader(c.Writer, c.Request.Body, constant.ImageStudioRequestMaxBytes)
	reader, err := c.Request.MultipartReader()
	if err != nil {
		return errors.New("invalid image form")
	}
	fields := make(map[string]string, 4)
	var references [][]byte
	var formats []string
	totalBytes := 0
	for count := 0; ; count++ {
		part, err := reader.NextPart()
		if err == io.EOF {
			break
		}
		if err != nil || count >= constant.ImageStudioMaxReferences+4 {
			return errors.New("invalid image form")
		}
		name := part.FormName()
		limit := int64(imageStudioPromptLimit * 4)
		if name == "image" {
			if len(references) >= constant.ImageStudioMaxReferences || part.FileName() == "" {
				return errors.New("invalid reference image count")
			}
			limit = imageStudioReferenceMaxBytes
		} else if (name != "prompt" && name != "aspect" && name != "context" && name != "model") || part.FileName() != "" {
			return errors.New("unsupported image field")
		} else if _, exists := fields[name]; exists {
			return errors.New("duplicate image field")
		}
		if name == "context" {
			limit = imageStudioContextMaxBytes
		}
		data, err := io.ReadAll(io.LimitReader(part, limit+1))
		if err != nil || int64(len(data)) > limit {
			return errors.New("image form exceeds limit")
		}
		if err := part.Close(); err != nil {
			return errors.New("invalid image form")
		}
		if name == "image" {
			totalBytes += len(data)
			if totalBytes > constant.ImageStudioReferencesMaxBytes {
				return errors.New("reference images exceed total limit")
			}
			config, format, err := image.DecodeConfig(bytes.NewReader(data))
			if err != nil || (format != "png" && format != "jpeg" && format != "webp") ||
				config.Width <= 0 || config.Height <= 0 || config.Width > imageStudioReferenceMaxEdge || config.Height > imageStudioReferenceMaxEdge {
				return errors.New("invalid reference image")
			}
			// Validate actual bytes, including references after the first one.
			if _, _, err := image.Decode(bytes.NewReader(data)); err != nil {
				return errors.New("invalid reference image")
			}
			references = append(references, data)
			formats = append(formats, format)
		} else {
			fields[name] = string(data)
		}
	}
	if len(references) == 0 {
		return errors.New("reference image required")
	}
	selected, supplied := fields["model"]
	if !supplied {
		selected = service.ImageStudioModel
	}
	spec, err := imageStudioSpecification(c, fields["prompt"], fields["aspect"], selected)
	if err != nil {
		return err
	}
	if err := configureImageStudioEdit(&spec, fields["prompt"], fields["aspect"], fields["context"]); err != nil {
		return err
	}
	if len(references) > 1 {
		guidance := "输入包含多张参考图片，请根据本轮要求使用各图的内容、人物、风格或构图，不要忽略后续参考图。"
		if fields["context"] != "" {
			guidance += "第一张是本轮所选版本的底图，其余是本轮新增参考图；历史要求只属于底图的祖先分支。"
		}
		spec.Prompt = guidance + "\n" + spec.Prompt
	}
	var body bytes.Buffer
	writer := multipart.NewWriter(&body)
	for field, value := range map[string]string{
		"model": spec.Model, "prompt": spec.Prompt, "size": spec.Size,
		"n": strconv.FormatUint(uint64(*spec.N), 10), "quality": spec.Quality,
		"response_format": spec.ResponseFormat, "output_format": "png", "background": "opaque", "stream": "false",
	} {
		if err := writer.WriteField(field, value); err != nil {
			return err
		}
	}
	for index, reference := range references {
		header := make(textproto.MIMEHeader)
		header.Set("Content-Disposition", `form-data; name="image"; filename="reference.`+formats[index]+`"`)
		header.Set("Content-Type", "image/"+formats[index])
		part, err := writer.CreatePart(header)
		if err != nil {
			return err
		}
		if _, err := part.Write(reference); err != nil {
			return err
		}
	}
	if err := writer.Close(); err != nil {
		return err
	}
	common.CleanupBodyStorage(c)
	c.Request.Body = io.NopCloser(bytes.NewReader(body.Bytes()))
	c.Request.ContentLength = int64(body.Len())
	c.Request.Header.Set("Content-Type", writer.FormDataContentType())
	return nil
}
