import { FONTS, getColors } from "../../canvas/constants";
import { drawImage, measureFonts, type ImageRequest, type ImageResponse } from "./image";

/** What the renderer writes besides the texts of the schema: marks, counts, separators and cut ends. */
const FIXED_CHARACTERS = `${String.fromCharCode(...Array.from({ length: 95 }, (_, i) => 32 + i))}·…`;

const reply = (response: ImageResponse) => self.postMessage(response);

self.onmessage = async ({ data }: MessageEvent<ImageRequest>) => {
  try {
    await loadFonts(data);
    reply("loaded");
    const { schema, theme, notation } = data;
    const canvas = drawImage(schema, theme, notation, (width, height) => new OffscreenCanvas(width, height));
    reply(canvas && await canvas.convertToBlob({ type: "image/png" }));
  } catch {
    reply(null);
  }
};

/**
 * Loads the font files for the texts of this picture. Nothing may use a font before that: in a worker,
 * Chromium keeps the substitute that it took while the file was missing.
 */
async function loadFonts({ schema, theme, fonts, fontWidth }: ImageRequest): Promise<void> {
  const available = (self as unknown as FontFaceSource).fonts;
  for (const font of fonts) available.add(new FontFace(...font));

  const texts = schema.entities.flatMap(({ name, comment, columns }) =>
    [name, comment, ...columns.flatMap((column) => [column.name, column.type, column.comment])]);
  const labels = Object.values(getColors(theme).entityStatus).map(({ label }) => label);
  const characters = [...new Set([FIXED_CHARACTERS, ...labels, ...texts].join(""))].join("");
  await Promise.all(Object.values(FONTS).map((font) => available.load(font, characters)));

  if (measureFonts(new OffscreenCanvas(1, 1)) !== fontWidth) throw new Error("The page has other fonts");
}
