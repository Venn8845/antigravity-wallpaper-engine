/** MIME types accepted by the upload route. No legacy asset directories are created. */
export function createMediaDirsKit() {
  return { UPLOAD_EXT: { 'video/mp4': 'mp4', 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' } };
}
