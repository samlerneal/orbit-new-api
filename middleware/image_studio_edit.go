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
	"github.com/gin-gonic/gin"
	_ "golang.org/x/image/webp"
)

const imageStudioReferenceMaxBytes = 10 * 1024 * 1024
const imageStudioReferenceMaxEdge = 4096

// Parse a bounded, single-image form in memory. Never trust client filenames,
// MIME types or pricing parameters, and never fetch client-supplied URLs.
func normalizeImageStudioEdit(c *gin.Context) error {
	c.Request.Body = http.MaxBytesReader(c.Writer, c.Request.Body, imageStudioReferenceMaxBytes+imageStudioContextMaxBytes+64*1024)
	reader, err := c.Request.MultipartReader()
	if err != nil {
		return errors.New("invalid image form")
	}
	fields := make(map[string]string, 2)
	var reference []byte
	for count := 0; ; count++ {
		part, err := reader.NextPart()
		if err == io.EOF {
			break
		}
		if err != nil || count >= 4 {
			return errors.New("invalid image form")
		}
		name := part.FormName()
		limit := int64(imageStudioPromptLimit * 4)
		if name == "image" {
			if reference != nil || part.FileName() == "" {
				return errors.New("one reference image is required")
			}
			limit = imageStudioReferenceMaxBytes
		} else if (name != "prompt" && name != "aspect" && name != "context") || part.FileName() != "" {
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
			reference = data
		} else {
			fields[name] = string(data)
		}
	}
	config, format, err := image.DecodeConfig(bytes.NewReader(reference))
	if err != nil || (format != "png" && format != "jpeg" && format != "webp") ||
		config.Width <= 0 || config.Height <= 0 || config.Width > imageStudioReferenceMaxEdge || config.Height > imageStudioReferenceMaxEdge {
		return errors.New("invalid reference image")
	}
	// Header-only checks accept truncated or corrupt files. Decode within the
	// already-validated pixel bound before any upstream request or pre-charge.
	if _, _, err := image.Decode(bytes.NewReader(reference)); err != nil {
		return errors.New("invalid reference image")
	}
	spec, err := imageStudioSpecification(c, fields["prompt"], fields["aspect"])
	if err != nil {
		return err
	}
	spec.Prompt, err = imageStudioEditPrompt(fields["prompt"], fields["aspect"], fields["context"])
	if err != nil {
		return err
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
	header := make(textproto.MIMEHeader)
	header.Set("Content-Disposition", `form-data; name="image"; filename="reference.`+format+`"`)
	header.Set("Content-Type", "image/"+format)
	part, err := writer.CreatePart(header)
	if err != nil {
		return err
	}
	if _, err := part.Write(reference); err != nil {
		return err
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
