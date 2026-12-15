package constant

import "fmt"

// Browser and relay enforce the same upload envelope. References are not output
// images and must never multiply the per-generated-image charge.
const ImageStudioMaxReferences = 8
const ImageStudioReferenceMaxBytes = 10 * 1024 * 1024
const ImageStudioReferencesMaxBytes = 20 * 1024 * 1024
const ImageStudioRequestMaxBytes = ImageStudioReferencesMaxBytes + 1024*1024

// The studio request, edit history and response validator share one aspect
// catalog. Values are returned by copy so callers cannot change the allowlist.
type ImageStudioAspect struct {
	Width, Height   uint32
	Ratio           string
	Orientation     string
	NormalizeCanvas bool
}

func (aspect ImageStudioAspect) Size() string {
	return fmt.Sprintf("%dx%d", aspect.Width, aspect.Height)
}

var imageStudioAspects = map[string]ImageStudioAspect{
	"square":         {Width: 1024, Height: 1024, Ratio: "1:1", Orientation: "正方形"},
	"landscape":      {Width: 1536, Height: 1024, Ratio: "3:2", Orientation: "横向"},
	"portrait":       {Width: 1024, Height: 1536, Ratio: "2:3", Orientation: "竖向"},
	"landscape_4_3":  {Width: 1024, Height: 768, Ratio: "4:3", Orientation: "横向", NormalizeCanvas: true},
	"portrait_3_4":   {Width: 768, Height: 1024, Ratio: "3:4", Orientation: "竖向", NormalizeCanvas: true},
	"landscape_16_9": {Width: 1280, Height: 720, Ratio: "16:9", Orientation: "横向", NormalizeCanvas: true},
	"portrait_9_16":  {Width: 720, Height: 1280, Ratio: "9:16", Orientation: "竖向", NormalizeCanvas: true},
}

func ImageStudioAspectByName(name string) (ImageStudioAspect, bool) {
	aspect, ok := imageStudioAspects[name]
	return aspect, ok
}

func IsImageStudioCanvasTarget(width, height uint32) bool {
	for _, aspect := range imageStudioAspects {
		if aspect.NormalizeCanvas && aspect.Width == width && aspect.Height == height {
			return true
		}
	}
	return false
}
