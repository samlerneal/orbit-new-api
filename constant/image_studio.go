package constant

// Browser and relay enforce the same upload envelope. References are not output
// images and must never multiply the per-generated-image charge.
const ImageStudioMaxReferences = 8
const ImageStudioReferenceMaxBytes = 10 * 1024 * 1024
const ImageStudioReferencesMaxBytes = 20 * 1024 * 1024
const ImageStudioRequestMaxBytes = ImageStudioReferencesMaxBytes + 1024*1024
