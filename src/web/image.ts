/** Shrinks an image to fit the screens and returns it as base64, keeping transparency. */
export async function shrink(file: File, max = 600) {
  const img = await createImageBitmap(file).catch(() => { throw new Error('تعذر فتح الصورة. اختر صورة PNG أو JPG'); });
  const scale = Math.min(1, max / Math.max(img.width, img.height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(img.width * scale));
  canvas.height = Math.max(1, Math.round(img.height * scale));
  canvas.getContext('2d')!.drawImage(img, 0, 0, canvas.width, canvas.height);
  const png = canvas.toDataURL('image/png').split(',')[1]!;
  return png.length < 390_000 ? png : canvas.toDataURL('image/webp', 0.85).split(',')[1]!;
}
