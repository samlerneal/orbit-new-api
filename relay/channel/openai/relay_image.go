package openai

import (
	"bytes"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"hash/crc32"
	"image"
	"image/png"
	"io"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/constant"
	"github.com/QuantumNous/new-api/dto"
	"github.com/QuantumNous/new-api/logger"
	relaycommon "github.com/QuantumNous/new-api/relay/common"
	"github.com/QuantumNous/new-api/relay/helper"
	"github.com/QuantumNous/new-api/service"
	"github.com/QuantumNous/new-api/types"

	"github.com/gin-gonic/gin"
	"github.com/tidwall/gjson"
	"github.com/tidwall/sjson"
	"golang.org/x/image/draw"
)

const imageStudioExpectedSizeContextKey = "image_studio_expected_size"
const imageStudioMaxDecodedBytes = 20 * 1024 * 1024
const imageStudioMaxResponseBytes = (imageStudioMaxDecodedBytes+2)/3*4 + 1024*1024
const imageStudioMaxSourceEdge = 4096

type imageStudioDimensions struct {
	width  uint32
	height uint32
}

type imageStudioValidationReason string

const (
	imageStudioReasonExpectedSizeInvalid imageStudioValidationReason = "EXPECTED_SIZE_INVALID"
	imageStudioReasonImageCountMismatch  imageStudioValidationReason = "IMAGE_COUNT_MISMATCH"
	imageStudioReasonB64Missing          imageStudioValidationReason = "B64_MISSING"
	imageStudioReasonB64Invalid          imageStudioValidationReason = "B64_INVALID"
	imageStudioReasonPNGInvalid          imageStudioValidationReason = "PNG_INVALID"
	imageStudioReasonDimensionMismatch   imageStudioValidationReason = "DIMENSION_MISMATCH"
	imageStudioReasonNormalizationFailed imageStudioValidationReason = "NORMALIZATION_FAILED"
)

type imageStudioValidationError struct {
	reason   imageStudioValidationReason
	expected imageStudioDimensions
	actual   imageStudioDimensions
}

func (err *imageStudioValidationError) Error() string {
	return "invalid image studio response"
}

func (err *imageStudioValidationError) safeLogMessage() string {
	expected := "unknown"
	if err.expected.width > 0 && err.expected.height > 0 {
		expected = fmt.Sprintf("%dx%d", err.expected.width, err.expected.height)
	}
	actual := "unknown"
	if err.actual.width > 0 && err.actual.height > 0 {
		actual = fmt.Sprintf("%dx%d", err.actual.width, err.actual.height)
	}
	return fmt.Sprintf("image studio response rejected: reason=%s expected=%s actual=%s", err.reason, expected, actual)
}

func newImageStudioValidationError(reason imageStudioValidationReason, expected, actual imageStudioDimensions) error {
	return &imageStudioValidationError{reason: reason, expected: expected, actual: actual}
}

func parseImageStudioSize(value string) (imageStudioDimensions, bool) {
	var dimensions imageStudioDimensions
	if _, err := fmt.Sscanf(value, "%dx%d", &dimensions.width, &dimensions.height); err != nil || dimensions.width == 0 || dimensions.height == 0 {
		return imageStudioDimensions{}, false
	}
	return dimensions, value == fmt.Sprintf("%dx%d", dimensions.width, dimensions.height)
}

// Full-canvas downsampling allows only pixel rounding on the short edge. It
// never crops, pads, or upscales; old square normalization remains independent.
func canDownsampleImageStudioCanvas(actual, expected imageStudioDimensions) bool {
	if !constant.IsImageStudioCanvasTarget(expected.width, expected.height) ||
		actual.width < expected.width || actual.height < expected.height ||
		actual.width > imageStudioMaxSourceEdge || actual.height > imageStudioMaxSourceEdge {
		return false
	}
	// Compare relative aspect error to 0.1% using bounded integer products.
	widthProduct := uint64(actual.width) * uint64(expected.height)
	heightProduct := uint64(actual.height) * uint64(expected.width)
	difference := widthProduct
	if widthProduct >= heightProduct {
		difference -= heightProduct
	} else {
		difference = heightProduct - widthProduct
	}
	if difference*1000 > heightProduct {
		return false
	}
	if expected.width > expected.height {
		return (uint64(actual.height)*uint64(expected.width)+uint64(actual.width)/2)/uint64(actual.width) == uint64(expected.height)
	}
	return (uint64(actual.width)*uint64(expected.height)+uint64(actual.height)/2)/uint64(actual.height) == uint64(expected.width)
}

// Validate both the compressed size and dimensions before allocating decoded pixels.
func prepareImageStudioPNG(value string, expected imageStudioDimensions, normalizeSquare, normalizeCanvas bool) (string, error) {
	if value == "" {
		return "", newImageStudioValidationError(imageStudioReasonB64Missing, expected, imageStudioDimensions{})
	}
	if len(value)%4 != 0 || strings.ContainsAny(value, " \t\r\n") {
		return "", newImageStudioValidationError(imageStudioReasonB64Invalid, expected, imageStudioDimensions{})
	}
	padded := 0
	if strings.HasSuffix(value, "==") {
		padded = 2
	} else if strings.HasSuffix(value, "=") {
		padded = 1
	}
	decodedLength := len(value)/4*3 - padded
	if decodedLength < 33 || decodedLength > imageStudioMaxDecodedBytes {
		return "", newImageStudioValidationError(imageStudioReasonB64Invalid, expected, imageStudioDimensions{})
	}
	decoded, err := base64.StdEncoding.DecodeString(value)
	if err != nil || len(decoded) != decodedLength {
		return "", newImageStudioValidationError(imageStudioReasonB64Invalid, expected, imageStudioDimensions{})
	}
	header := decoded[:33]
	if string(header[:8]) != "\x89PNG\r\n\x1a\n" || binary.BigEndian.Uint32(header[8:12]) != 13 || string(header[12:16]) != "IHDR" || binary.BigEndian.Uint32(header[29:33]) != crc32.ChecksumIEEE(header[12:29]) {
		return "", newImageStudioValidationError(imageStudioReasonPNGInvalid, expected, imageStudioDimensions{})
	}
	dimensions := imageStudioDimensions{
		width:  binary.BigEndian.Uint32(header[16:20]),
		height: binary.BigEndian.Uint32(header[20:24]),
	}
	if dimensions.width == 0 || dimensions.height == 0 {
		return "", newImageStudioValidationError(imageStudioReasonPNGInvalid, expected, dimensions)
	}
	canDownsample := normalizeSquare && expected == (imageStudioDimensions{1024, 1024}) &&
		dimensions.width == dimensions.height && dimensions.width >= expected.width
	if normalizeCanvas {
		canDownsample = canDownsample || canDownsampleImageStudioCanvas(dimensions, expected)
	}
	if dimensions.width > imageStudioMaxSourceEdge || dimensions.height > imageStudioMaxSourceEdge || (dimensions != expected && !canDownsample) {
		return "", newImageStudioValidationError(imageStudioReasonDimensionMismatch, expected, dimensions)
	}
	config, err := png.DecodeConfig(bytes.NewReader(decoded))
	if err != nil || config.Width != int(dimensions.width) || config.Height != int(dimensions.height) {
		return "", newImageStudioValidationError(imageStudioReasonPNGInvalid, expected, dimensions)
	}
	source, err := png.Decode(bytes.NewReader(decoded))
	if err != nil {
		return "", newImageStudioValidationError(imageStudioReasonPNGInvalid, expected, dimensions)
	}
	if dimensions == expected {
		return value, nil
	}
	destination := image.NewNRGBA(image.Rect(0, 0, int(expected.width), int(expected.height)))
	draw.CatmullRom.Scale(destination, destination.Bounds(), source, source.Bounds(), draw.Src, nil)
	var output bytes.Buffer
	if err := png.Encode(&output, destination); err != nil {
		return "", newImageStudioValidationError(imageStudioReasonNormalizationFailed, expected, dimensions)
	}
	return base64.StdEncoding.EncodeToString(output.Bytes()), nil
}

func prepareImageStudioResponse(c *gin.Context, responseBody []byte) ([]byte, error) {
	expectedSize, ok := c.Get(imageStudioExpectedSizeContextKey)
	if !ok {
		return nil, newImageStudioValidationError(imageStudioReasonExpectedSizeInvalid, imageStudioDimensions{}, imageStudioDimensions{})
	}
	expectedSizeString, ok := expectedSize.(string)
	if !ok {
		return nil, newImageStudioValidationError(imageStudioReasonExpectedSizeInvalid, imageStudioDimensions{}, imageStudioDimensions{})
	}
	expected, ok := parseImageStudioSize(expectedSizeString)
	if !ok {
		return nil, newImageStudioValidationError(imageStudioReasonExpectedSizeInvalid, imageStudioDimensions{}, imageStudioDimensions{})
	}
	if !gjson.GetBytes(responseBody, "data").IsArray() || gjson.GetBytes(responseBody, "data.#").Int() != 1 {
		return nil, newImageStudioValidationError(imageStudioReasonImageCountMismatch, expected, imageStudioDimensions{})
	}
	image := gjson.GetBytes(responseBody, "data.0")
	if image.Type != gjson.JSON || !image.Get("b64_json").Exists() {
		return nil, newImageStudioValidationError(imageStudioReasonB64Missing, expected, imageStudioDimensions{})
	}
	if image.Get("b64_json").Type != gjson.String {
		return nil, newImageStudioValidationError(imageStudioReasonB64Invalid, expected, imageStudioDimensions{})
	}
	normalizeSquare := common.GetContextKeyBool(c, constant.ContextKeyImageStudioSquareNormalization) && expectedSizeString == "1024x1024"
	normalizeCanvas := common.GetContextKeyBool(c, constant.ContextKeyImageStudioCanvasNormalization) && constant.IsImageStudioCanvasTarget(expected.width, expected.height)
	prepared, err := prepareImageStudioPNG(image.Get("b64_json").String(), expected, normalizeSquare, normalizeCanvas)
	if err != nil {
		return nil, err
	}
	if !normalizeSquare && !normalizeCanvas {
		return responseBody, nil
	}
	responseBody, err = sjson.SetBytes(responseBody, "data.0.b64_json", prepared)
	if err != nil {
		return nil, newImageStudioValidationError(imageStudioReasonNormalizationFailed, expected, imageStudioDimensions{})
	}
	// Preserve usage and all unrelated fields; size metadata must describe delivered pixels.
	for _, path := range []string{"size", "data.0.size"} {
		if gjson.GetBytes(responseBody, path).Exists() {
			responseBody, err = sjson.SetBytes(responseBody, path, expectedSizeString)
			if err != nil {
				return nil, newImageStudioValidationError(imageStudioReasonNormalizationFailed, expected, imageStudioDimensions{})
			}
		}
	}
	return responseBody, nil
}

func updateOpenAIImageCount(info *relaycommon.RelayInfo, count int64) {
	if info == nil || !info.PriceData.UsePrice || count <= 0 || count > int64(dto.MaxImageN) {
		return
	}
	info.PriceData.AddOtherRatio("n", float64(count))
}

// OpenaiImageHandler handles non-streaming OpenAI image responses
// (generations/edits), returning the parsed usage for billing.
func OpenaiImageHandler(c *gin.Context, info *relaycommon.RelayInfo, resp *http.Response) (*dto.Usage, *types.NewAPIError) {
	defer service.CloseResponseBodyGracefully(resp)

	var reader io.Reader = resp.Body
	isImageStudio := c.Request.URL.Path == "/pg/images/generations" || c.Request.URL.Path == "/pg/images/edits"
	if isImageStudio {
		reader = io.LimitReader(reader, imageStudioMaxResponseBytes+1)
	}
	responseBody, err := io.ReadAll(reader)
	if err != nil {
		return nil, types.NewOpenAIError(err, types.ErrorCodeReadResponseBodyFailed, http.StatusInternalServerError)
	}
	if isImageStudio && len(responseBody) > imageStudioMaxResponseBytes {
		return nil, types.NewOpenAIError(fmt.Errorf("image studio response too large"), types.ErrorCodeBadResponseBody, http.StatusInternalServerError)
	}

	var usageResp dto.SimpleResponse
	err = common.Unmarshal(responseBody, &usageResp)
	if err != nil {
		return nil, types.NewOpenAIError(err, types.ErrorCodeBadResponseBody, http.StatusInternalServerError)
	}

	if oaiError := usageResp.GetOpenAIError(); oaiError != nil && oaiError.Type != "" {
		return nil, types.WithOpenAIError(*oaiError, resp.StatusCode)
	}
	if isImageStudio {
		responseBody, err = prepareImageStudioResponse(c, responseBody)
		if err != nil {
			if validationErr, ok := err.(*imageStudioValidationError); ok {
				logger.LogError(c, validationErr.safeLogMessage())
			} else {
				logger.LogError(c, "image studio response rejected: reason=UNKNOWN expected=unknown actual=unknown")
			}
			return nil, types.NewOpenAIError(err, types.ErrorCodeBadResponseBody, http.StatusInternalServerError)
		}
		expected, _ := parseImageStudioSize(c.GetString(imageStudioExpectedSizeContextKey))
		normalizedCanvas := common.GetContextKeyBool(c, constant.ContextKeyImageStudioCanvasNormalization) && constant.IsImageStudioCanvasTarget(expected.width, expected.height)
		if normalizedCanvas || (common.GetContextKeyBool(c, constant.ContextKeyImageStudioSquareNormalization) && c.GetString(imageStudioExpectedSizeContextKey) == "1024x1024") {
			// The transformed JSON is uncompressed and no longer matches upstream validators.
			for _, header := range []string{"Content-Encoding", "Content-MD5", "Digest", "Content-Digest", "Repr-Digest", "ETag"} {
				resp.Header.Del(header)
			}
		}
	}

	updateOpenAIImageCount(info, gjson.GetBytes(responseBody, "data.#").Int())
	if isImageStudio {
		if err := service.PersistImageTaskResult(c.Request.Context(), responseBody); err != nil {
			return nil, types.NewOpenAIError(fmt.Errorf("image task result could not be retained"), types.ErrorCodeBadResponseBody, http.StatusServiceUnavailable)
		}
	}

	// 写入新的 response body
	service.IOCopyBytesGracefully(c, resp, responseBody)

	normalizeOpenAIUsage(&usageResp.Usage)
	applyUsagePostProcessing(info, &usageResp.Usage, responseBody)
	return &usageResp.Usage, nil
}

// normalizeOpenAIUsage maps the OpenAI Images usage shape (input_tokens /
// output_tokens / input_tokens_details) onto the canonical prompt/completion
// fields. It is used only on the OpenAI image relay paths (generations/edits,
// streaming and non-streaming): the image API never returns prompt_tokens /
// completion_tokens, so the overwrite (=) semantics here are equivalent to the
// previous additive (+=) behavior while avoiding any future double-counting if
// both field sets are ever populated. Do not reuse this on chat/embedding paths
// without revisiting the overwrite semantics.
func normalizeOpenAIUsage(usage *dto.Usage) {
	if usage == nil {
		return
	}
	if usage.InputTokens != 0 {
		usage.PromptTokens = usage.InputTokens
	}
	if usage.OutputTokens != 0 {
		usage.CompletionTokens = usage.OutputTokens
	}
	if usage.InputTokensDetails != nil {
		usage.PromptTokensDetails.CachedTokens = usage.InputTokensDetails.CachedTokens
		usage.PromptTokensDetails.CachedCreationTokens = usage.InputTokensDetails.CachedCreationTokens
		usage.PromptTokensDetails.CacheWriteTokens = usage.InputTokensDetails.CacheWriteTokens
		usage.PromptTokensDetails.ImageTokens = usage.InputTokensDetails.ImageTokens
		usage.PromptTokensDetails.TextTokens = usage.InputTokensDetails.TextTokens
		usage.PromptTokensDetails.AudioTokens = usage.InputTokensDetails.AudioTokens
	}
	if usage.TotalTokens == 0 {
		usage.TotalTokens = usage.PromptTokens + usage.CompletionTokens
	}
}

func OpenaiImageStreamHandler(c *gin.Context, info *relaycommon.RelayInfo, resp *http.Response) (*dto.Usage, *types.NewAPIError) {
	if resp == nil || resp.Body == nil {
		logger.LogError(c, "invalid image stream response")
		return nil, types.NewOpenAIError(fmt.Errorf("invalid response"), types.ErrorCodeBadResponse, http.StatusInternalServerError)
	}

	contentType := strings.ToLower(resp.Header.Get("Content-Type"))
	if resp.StatusCode < http.StatusOK || resp.StatusCode >= http.StatusMultipleChoices {
		return OpenaiImageHandler(c, info, resp)
	}
	if !strings.Contains(contentType, "text/event-stream") {
		return openaiImageJSONAsStreamHandler(c, info, resp)
	}
	// Reuse the shared streaming engine (helper.StreamScannerHandler) so the
	// image streaming path gets the same ping keepalive, streaming-timeout
	// watchdog, client-disconnect detection, panic recovery and goroutine
	// cleanup as every other relay stream. The scanner delivers only the
	// "data:" payload, so the SSE "event:" line is rebuilt from the JSON "type"
	// field (real OpenAI image events keep event == type).
	usage := &dto.Usage{}
	var lastStreamData []byte
	var completedImages int64

	helper.StreamScannerHandler(c, resp, info, func(data string, sr *helper.StreamResult) {
		raw := common.StringToByteSlice(data)
		lastStreamData = raw
		if isOpenAIImageStreamErrorEvent(raw) {
			// Record the error as a soft error; the scanner drives the final
			// EndReason. HasErrors() flags the failure for logging/handling.
			sr.Error(fmt.Errorf("%s", extractOpenAIImageStreamErrorMessage(raw)))
		}
		var chunk struct {
			Type  string    `json:"type"`
			Usage dto.Usage `json:"usage"`
		}
		if err := common.Unmarshal(raw, &chunk); err == nil {
			normalizeOpenAIUsage(&chunk.Usage)
			if service.ValidUsage(&chunk.Usage) {
				usage = &chunk.Usage
			}
			if chunk.Type == "image_generation.completed" || chunk.Type == "image_edit.completed" {
				completedImages++
			}
		}
		if err := writeOpenaiImageStreamChunk(c, raw); err != nil {
			sr.Stop(err)
		}
	})

	// StreamScannerHandler consumes the upstream [DONE]; re-emit it so the
	// client still receives a terminal data: [DONE].
	if info.StreamStatus != nil && info.StreamStatus.EndReason == relaycommon.StreamEndReasonDone {
		helper.Done(c)
	}

	applyUsagePostProcessing(info, usage, lastStreamData)
	// Only trust completedImages when upstream finished the stream (done/eof).
	// On client-side aborts (client_gone, or handler_stop from a failed client
	// write) the counter undercounts what upstream actually generated and
	// charged, so keep the requested n — otherwise a client could pay for one
	// image by disconnecting right after the first completed event. The abort
	// guard only blocks lowering the charge: if completed events already
	// exceed the recorded n, bill the higher actual count regardless.
	if info.StreamStatus != nil {
		upstreamFinished := info.StreamStatus.EndReason == relaycommon.StreamEndReasonDone ||
			info.StreamStatus.EndReason == relaycommon.StreamEndReasonEOF
		requestedN := 1.0
		if n, ok := info.PriceData.OtherRatios()["n"]; ok {
			requestedN = n
		}
		if upstreamFinished || float64(completedImages) > requestedN {
			updateOpenAIImageCount(info, completedImages)
		}
	}
	return usage, nil
}

// writeOpenaiImageStreamChunk rebuilds the SSE frame for an image stream chunk:
// it emits an "event:" line derived from the JSON "type" field (when present)
// followed by the verbatim "data:" payload, mirroring helper.ResponseChunkData.
func writeOpenaiImageStreamChunk(c *gin.Context, data []byte) error {
	var payload struct {
		Type string `json:"type"`
	}
	_ = common.Unmarshal(data, &payload)
	if eventName := strings.TrimSpace(payload.Type); eventName != "" {
		return helper.ResponseChunkData(c, dto.ResponsesStreamResponse{Type: eventName}, string(data))
	}
	return helper.StringData(c, string(data))
}

// isOpenAIImageStreamErrorEvent detects upstream error chunks by JSON content
// only ("type" of error/upstream_error, or a non-empty "error" field). The SSE
// "event:" line is not available here: StreamScannerHandler delivers only the
// "data:" payload. A payload carrying just a "message" key is deliberately NOT
// treated as an error to avoid false positives.
func isOpenAIImageStreamErrorEvent(data []byte) bool {
	if !json.Valid(data) {
		return false
	}
	var payload struct {
		Type  string          `json:"type"`
		Error json.RawMessage `json:"error"`
	}
	if err := common.Unmarshal(data, &payload); err != nil {
		return false
	}
	payloadType := strings.ToLower(strings.TrimSpace(payload.Type))
	return payloadType == "error" || payloadType == "upstream_error" || len(payload.Error) > 0
}

func extractOpenAIImageStreamErrorMessage(data []byte) string {
	if len(data) == 0 || !json.Valid(data) {
		return "upstream image stream returned error event"
	}
	var payload struct {
		Message string          `json:"message"`
		Error   json.RawMessage `json:"error"`
	}
	if err := common.Unmarshal(data, &payload); err != nil {
		return "upstream image stream returned error event"
	}
	if msg := strings.TrimSpace(payload.Message); msg != "" {
		return msg
	}
	if len(payload.Error) > 0 {
		var nested struct {
			Message string `json:"message"`
		}
		if err := common.Unmarshal(payload.Error, &nested); err == nil {
			if msg := strings.TrimSpace(nested.Message); msg != "" {
				return msg
			}
		}
		if msg := strings.TrimSpace(common.JsonRawMessageToString(payload.Error)); msg != "" {
			return msg
		}
	}
	return "upstream image stream returned error event"
}

func openaiImageJSONAsStreamHandler(c *gin.Context, info *relaycommon.RelayInfo, resp *http.Response) (*dto.Usage, *types.NewAPIError) {
	defer service.CloseResponseBodyGracefully(resp)

	responseBody, err := io.ReadAll(resp.Body)
	if err != nil {
		return nil, types.NewOpenAIError(err, types.ErrorCodeReadResponseBodyFailed, http.StatusInternalServerError)
	}

	// Only decode usage/error. Do not Unmarshal data[] into dto.ImageResponse —
	// b64_json values are large and would be copied into Go strings then
	// re-marshaled for each SSE event.
	var usageResp dto.SimpleResponse
	if err := common.Unmarshal(responseBody, &usageResp); err != nil {
		return nil, types.NewOpenAIError(err, types.ErrorCodeBadResponseBody, http.StatusInternalServerError)
	}
	if oaiError := usageResp.GetOpenAIError(); oaiError != nil && oaiError.Type != "" {
		return nil, types.WithOpenAIError(*oaiError, resp.StatusCode)
	}
	normalizeOpenAIUsage(&usageResp.Usage)
	applyUsagePostProcessing(info, &usageResp.Usage, responseBody)

	imageCount := gjson.GetBytes(responseBody, "data.#").Int()
	updateOpenAIImageCount(info, imageCount)

	helper.SetEventStreamHeaders(c)
	c.Status(http.StatusOK)

	created := gjson.GetBytes(responseBody, "created").Int()
	if created == 0 {
		created = time.Now().Unix()
	}
	if info != nil {
		info.SetFirstResponseTime()
	}

	validUsage := service.ValidUsage(&usageResp.Usage)
	var usageJSON []byte
	if validUsage {
		usageJSON, err = common.Marshal(usageResp.Usage)
		if err != nil {
			return nil, types.NewOpenAIError(err, types.ErrorCodeBadResponseBody, http.StatusInternalServerError)
		}
	}

	for i := int64(0); i < imageCount; i++ {
		image := gjson.GetBytes(responseBody, "data."+strconv.FormatInt(i, 10))
		payload := []byte(`{"type":"image_generation.completed"}`)
		payload, err = sjson.SetBytes(payload, "created_at", created)
		if err != nil {
			return nil, types.NewOpenAIError(err, types.ErrorCodeBadResponseBody, http.StatusInternalServerError)
		}
		if validUsage {
			payload, err = sjson.SetRawBytes(payload, "usage", usageJSON)
			if err != nil {
				return nil, types.NewOpenAIError(err, types.ErrorCodeBadResponseBody, http.StatusInternalServerError)
			}
		}
		// b64_json goes last: every sjson.Set* reallocates the whole payload,
		// so inserting the large blob after all small fields avoids re-copying
		// multi-MB buffers.
		for _, field := range []string{"url", "revised_prompt", "b64_json"} {
			value := image.Get(field)
			if value.Type != gjson.String || value.Raw == `""` {
				continue
			}
			raw := []byte(value.Raw)
			if value.Index > 0 {
				raw = responseBody[value.Index : value.Index+len(value.Raw)]
			}
			payload, err = sjson.SetRawBytes(payload, field, raw)
			if err != nil {
				return nil, types.NewOpenAIError(err, types.ErrorCodeBadResponseBody, http.StatusInternalServerError)
			}
		}
		if writeErr := helper.ResponseChunkData(c, dto.ResponsesStreamResponse{Type: "image_generation.completed"}, string(payload)); writeErr != nil {
			if info != nil && info.StreamStatus != nil {
				info.StreamStatus.SetEndReason(relaycommon.StreamEndReasonClientGone, writeErr)
			}
			return &usageResp.Usage, nil
		}
	}
	if err := writeOpenaiImageStreamDone(c); err != nil {
		if info != nil && info.StreamStatus != nil {
			info.StreamStatus.SetEndReason(relaycommon.StreamEndReasonClientGone, err)
		}
		return &usageResp.Usage, nil
	}
	if info != nil {
		info.ReceivedResponseCount += int(imageCount)
		if info.StreamStatus == nil {
			info.StreamStatus = relaycommon.NewStreamStatus()
		}
		info.StreamStatus.SetEndReason(relaycommon.StreamEndReasonDone, nil)
	}
	return &usageResp.Usage, nil
}

func writeOpenaiImageStreamDone(c *gin.Context) error {
	return helper.StringData(c, "[DONE]")
}
