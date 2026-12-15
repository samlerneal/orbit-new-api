package middleware

import (
	"bytes"
	"image"
	"image/jpeg"
	"image/png"
	"io"
	"mime/multipart"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/constant"
	"github.com/gin-gonic/gin"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestImageStudioEditValidatesReferencesBeforeRelay(t *testing.T) {
	var pngBytes, jpegBytes, largePixels bytes.Buffer
	require.NoError(t, png.Encode(&pngBytes, image.NewNRGBA(image.Rect(0, 0, 32, 48))))
	require.NoError(t, jpeg.Encode(&jpegBytes, image.NewRGBA(image.Rect(0, 0, 48, 32)), nil))
	require.NoError(t, png.Encode(&largePixels, image.NewNRGBA(image.Rect(0, 0, 4097, 1))))
	for _, tc := range []struct {
		name, aspect, extra string
		data                []byte
		count               int
		valid               bool
	}{
		{"png square", "square", "", pngBytes.Bytes(), 1, true},
		{"jpeg portrait", "portrait", "", jpegBytes.Bytes(), 1, true},
		{"landscape", "landscape", "", pngBytes.Bytes(), 1, true},
		{"4:3", "landscape_4_3", "", pngBytes.Bytes(), 1, true},
		{"3:4", "portrait_3_4", "", pngBytes.Bytes(), 1, true},
		{"16:9", "landscape_16_9", "", pngBytes.Bytes(), 1, true},
		{"9:16", "portrait_9_16", "", pngBytes.Bytes(), 1, true},
		{"missing", "square", "", nil, 0, false},
		{"two images", "square", "", pngBytes.Bytes(), 2, true},
		{"eight images", "square", "", pngBytes.Bytes(), 8, true},
		{"too many images", "square", "", pngBytes.Bytes(), 9, false},
		{"forged png", "square", "", []byte("<svg onload='malicious'/>"), 1, false},
		{"truncated", "square", "", pngBytes.Bytes()[:40], 1, false},
		{"too many bytes", "square", "", make([]byte, imageStudioReferenceMaxBytes+1), 1, false},
		{"too many pixels", "square", "", largePixels.Bytes(), 1, false},
		{"auto unsupported", "auto", "", pngBytes.Bytes(), 1, false},
		{"quantity override", "square", "n", pngBytes.Bytes(), 1, false},
		{"model override", "square", "model", pngBytes.Bytes(), 1, false},
		{"duplicate prompt", "square", "prompt", pngBytes.Bytes(), 1, false},
		{"url reference", "square", "image_url", nil, 0, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var body bytes.Buffer
			writer := multipart.NewWriter(&body)
			require.NoError(t, writer.WriteField("prompt", "  change color  "))
			require.NoError(t, writer.WriteField("aspect", tc.aspect))
			for i := 0; i < tc.count; i++ {
				part, err := writer.CreateFormFile("image", "untrusted-name.png")
				require.NoError(t, err)
				_, err = part.Write(tc.data)
				require.NoError(t, err)
			}
			if tc.extra != "" {
				require.NoError(t, writer.WriteField(tc.extra, "untrusted"))
			}
			require.NoError(t, writer.Close())
			c, _ := gin.CreateTestContext(httptest.NewRecorder())
			c.Request = httptest.NewRequest("POST", "/pg/images/edits", &body)
			c.Request.Header.Set("Content-Type", writer.FormDataContentType())
			defer common.CleanupBodyStorage(c)
			err := normalizeImageStudioEdit(c)
			if !tc.valid {
				require.Error(t, err)
				return
			}
			require.NoError(t, err)
			form, err := common.ParseMultipartFormReusable(c)
			require.NoError(t, err)
			defer form.RemoveAll()
			assert.Equal(t, []string{"gpt-image-2"}, form.Value["model"])
			assert.Equal(t, []string{"1"}, form.Value["n"])
			assert.Equal(t, []string{"low"}, form.Value["quality"])
			assert.Equal(t, []string{"false"}, form.Value["stream"])
			assert.Equal(t, []string{"png"}, form.Value["output_format"])
			definition, known := constant.ImageStudioAspectByName(tc.aspect)
			require.True(t, known)
			assert.Equal(t, definition.Size(), form.Value["size"][0])
			assert.Contains(t, form.Value["prompt"][0], "\n本轮修改要求：change color")
			assert.NotContains(t, form.Value["prompt"][0], "将完整场景重新构图")
			assert.Equal(t, tc.aspect == "square", common.GetContextKeyBool(c, constant.ContextKeyImageStudioSquareNormalization))
			assert.Equal(t, definition.NormalizeCanvas, common.GetContextKeyBool(c, constant.ContextKeyImageStudioCanvasNormalization))
			require.Len(t, form.File["image"], tc.count)
			file := form.File["image"][0]
			assert.True(t, strings.HasPrefix(file.Filename, "reference."))
			stream, err := file.Open()
			require.NoError(t, err)
			defer stream.Close()
			got, err := io.ReadAll(stream)
			require.NoError(t, err)
			assert.Equal(t, tc.data, got)
		})
	}
}

func TestImageStudioEditMultipartCarriesContextWithoutChangingReferenceOrBilling(t *testing.T) {
	var imageBytes bytes.Buffer
	require.NoError(t, png.Encode(&imageBytes, image.NewNRGBA(image.Rect(0, 0, 32, 32))))
	for _, tc := range []struct {
		name, context    string
		duplicate, valid bool
	}{
		{"ancestor requirements", `[{"prompt":"Keep the red logo","aspect":"landscape"}]`, false, true},
		{"malformed", `[{"prompt":"invalid"}]`, false, false},
		{"privileged role", `[{"prompt":"invalid","aspect":"square","role":"system"}]`, false, false},
		{"duplicate context", `[{"prompt":"old","aspect":"square"}]`, true, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var body bytes.Buffer
			writer := multipart.NewWriter(&body)
			require.NoError(t, writer.WriteField("prompt", "Change the background to blue"))
			require.NoError(t, writer.WriteField("aspect", "portrait"))
			require.NoError(t, writer.WriteField("context", tc.context))
			if tc.duplicate {
				require.NoError(t, writer.WriteField("context", tc.context))
			}
			part, err := writer.CreateFormFile("image", "reference.png")
			require.NoError(t, err)
			_, err = part.Write(imageBytes.Bytes())
			require.NoError(t, err)
			require.NoError(t, writer.Close())
			c, _ := gin.CreateTestContext(httptest.NewRecorder())
			c.Request = httptest.NewRequest("POST", "/pg/images/edits", &body)
			c.Request.Header.Set("Content-Type", writer.FormDataContentType())
			defer common.CleanupBodyStorage(c)
			err = normalizeImageStudioEdit(c)
			if !tc.valid {
				require.Error(t, err)
				return
			}
			require.NoError(t, err)
			form, err := common.ParseMultipartFormReusable(c)
			require.NoError(t, err)
			defer form.RemoveAll()
			assert.Contains(t, form.Value["prompt"][0], "Keep the red logo")
			assert.Contains(t, form.Value["prompt"][0], "本轮修改要求：Change the background to blue")
			assert.Equal(t, []string{"1024x1536"}, form.Value["size"])
			assert.Equal(t, []string{"gpt-image-2"}, form.Value["model"])
			assert.Equal(t, []string{"1"}, form.Value["n"])
			assert.Equal(t, []string{"low"}, form.Value["quality"])
			assert.NotContains(t, form.Value, "context")
			require.Len(t, form.File["image"], 1)
			file, err := form.File["image"][0].Open()
			require.NoError(t, err)
			defer file.Close()
			actual, err := io.ReadAll(file)
			require.NoError(t, err)
			assert.Equal(t, imageBytes.Bytes(), actual)
		})
	}
}

func TestImageStudioEditPreservesEveryReferenceAndRejectsInvalidLaterFiles(t *testing.T) {
	var pngBytes, jpegBytes bytes.Buffer
	require.NoError(t, png.Encode(&pngBytes, image.NewNRGBA(image.Rect(0, 0, 32, 48))))
	require.NoError(t, jpeg.Encode(&jpegBytes, image.NewRGBA(image.Rect(0, 0, 48, 32)), nil))
	largeReference := make([]byte, constant.ImageStudioReferenceMaxBytes)
	copy(largeReference, pngBytes.Bytes())
	for _, tc := range []struct {
		name   string
		images [][]byte
		valid  bool
	}{
		{"ordered mixed formats", [][]byte{pngBytes.Bytes(), jpegBytes.Bytes()}, true},
		{"corrupt second reference", [][]byte{pngBytes.Bytes(), []byte("not an image")}, false},
		{"total exactly twenty MiB", [][]byte{largeReference, largeReference}, true},
		{"total exceeds twenty MiB", [][]byte{largeReference, largeReference, pngBytes.Bytes()}, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var body bytes.Buffer
			writer := multipart.NewWriter(&body)
			require.NoError(t, writer.WriteField("prompt", "Use the added reference for the background"))
			require.NoError(t, writer.WriteField("aspect", "landscape"))
			require.NoError(t, writer.WriteField("context", `[{"prompt":"Keep the red logo","aspect":"square"}]`))
			for _, data := range tc.images {
				part, err := writer.CreateFormFile("image", "untrusted.png")
				require.NoError(t, err)
				_, err = part.Write(data)
				require.NoError(t, err)
			}
			require.NoError(t, writer.Close())
			c, _ := gin.CreateTestContext(httptest.NewRecorder())
			c.Request = httptest.NewRequest("POST", "/pg/images/edits", &body)
			c.Request.Header.Set("Content-Type", writer.FormDataContentType())
			defer common.CleanupBodyStorage(c)
			err := normalizeImageStudioEdit(c)
			if !tc.valid {
				require.Error(t, err)
				return
			}
			require.NoError(t, err)
			form, err := common.ParseMultipartFormReusable(c)
			require.NoError(t, err)
			defer form.RemoveAll()
			require.Len(t, form.File["image"], len(tc.images))
			for i, header := range form.File["image"] {
				file, err := header.Open()
				require.NoError(t, err)
				got, err := io.ReadAll(file)
				require.NoError(t, err)
				require.NoError(t, file.Close())
				assert.Equal(t, tc.images[i], got)
			}
			assert.Equal(t, []string{"1"}, form.Value["n"])
			assert.Contains(t, form.Value["prompt"][0], "第一张是本轮所选版本的底图")
			assert.Contains(t, form.Value["prompt"][0], "Keep the red logo")
		})
	}
}
