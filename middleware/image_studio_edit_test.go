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

func TestImageStudioEditValidatesSingleReferenceBeforeRelay(t *testing.T) {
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
		{"missing", "square", "", nil, 0, false},
		{"two images", "square", "", pngBytes.Bytes(), 2, false},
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
			assert.Equal(t, imageStudioAspectPolicies[tc.aspect].size, form.Value["size"][0])
			assert.Contains(t, form.Value["prompt"][0], "\n场景内容：change color\n")
			assert.Equal(t, tc.aspect == "square", common.GetContextKeyBool(c, constant.ContextKeyImageStudioSquareNormalization))
			require.Len(t, form.File["image"], 1)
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
