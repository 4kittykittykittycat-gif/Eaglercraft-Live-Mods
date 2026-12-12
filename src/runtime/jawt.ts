/**
 * java.awt for mod code, without a screen: images in memory (BufferedImage, Raster, ColorModel,
 * a Graphics2D that fills and copies pixels), Color, and the geometry value classes with public
 * fields (Rectangle, Point, Point2D, Dimension). javax.imageio reads and writes PNG.
 * Toolkit, windows and Desktop stay unavailable (a page has no desktop).
 */
import { JArray } from "./values.ts";
import { invokeStatic as libStatic, type VM } from "./classlib.ts";
import { crc32, deflateStored, inflateRaw } from "./jzip.ts";

export const NOT_AWT = Symbol("not awt");

const TYPE_INT_RGB = 1, TYPE_INT_ARGB = 2;

export class JColor {
  constructor(readonly argb: number) {}
}
export class JImage {
  px: Int32Array;
  constructor(
    readonly w: number,
    readonly h: number,
    readonly type: number,
  ) {
    this.px = new Int32Array(w * h);
  }
  get alpha(): boolean {
    return this.type !== TYPE_INT_RGB && this.type !== 5 && this.type !== 4 && this.type !== 10 && this.type !== 1;
  }
}
export class JGraphics {
  color = 0xff000000 | 0;
  background = 0xff000000 | 0;
  constructor(readonly img: JImage) {}
}
export class JColorModel {
  constructor(readonly alpha: boolean) {}
}
export class JRaster {
  constructor(readonly img: JImage) {}
}
/** Geometry values: their public fields (x, y, width, height) live here. */
export class JGeom {
  constructor(
    readonly cls: string,
    readonly f: Record<string, number>,
  ) {}
}

const GEOM_FIELDS: Record<string, string[]> = {
  "java/awt/Rectangle": ["x", "y", "width", "height"],
  "java/awt/Point": ["x", "y"],
  "java/awt/Dimension": ["width", "height"],
  "java/awt/geom/Point2D$Float": ["x", "y"],
  "java/awt/geom/Point2D$Double": ["x", "y"],
  "java/awt/geom/Rectangle2D$Float": ["x", "y", "width", "height"],
  "java/awt/geom/Rectangle2D$Double": ["x", "y", "width", "height"],
  "java/awt/Insets": ["top", "left", "bottom", "right"],
};

const NAMED: Record<string, number> = {
  white: 0xffffff, WHITE: 0xffffff, lightGray: 0xc0c0c0, LIGHT_GRAY: 0xc0c0c0, gray: 0x808080, GRAY: 0x808080,
  darkGray: 0x404040, DARK_GRAY: 0x404040, black: 0, BLACK: 0, red: 0xff0000, RED: 0xff0000, pink: 0xffafaf, PINK: 0xffafaf,
  orange: 0xffc800, ORANGE: 0xffc800, yellow: 0xffff00, YELLOW: 0xffff00, green: 0x00ff00, GREEN: 0x00ff00,
  magenta: 0xff00ff, MAGENTA: 0xff00ff, cyan: 0x00ffff, CYAN: 0x00ffff, blue: 0x0000ff, BLUE: 0x0000ff,
};

const clamp255 = (x: number) => Math.max(0, Math.min(255, x | 0));
const f255 = (x: number) => clamp255(Math.round(x * 255));

/** Color.HSBtoRGB, as java.awt.Color computes it. */
export function hsbToRgb(hue: number, sat: number, bri: number): number {
  let r = 0, g = 0, b = 0;
  if (sat === 0) r = g = b = Math.trunc(bri * 255 + 0.5);
  else {
    // float arithmetic, as java.awt.Color does it
    const F = Math.fround;
    const h = F(F(hue - F(Math.floor(hue))) * 6);
    const f = F(h - F(Math.floor(h)));
    const p = F(bri * F(1 - sat)), q = F(bri * F(1 - F(sat * f))), t = F(bri * F(1 - F(sat * F(1 - f))));
    const [rr, gg, bb] = [[bri, t, p], [q, bri, p], [p, bri, t], [p, q, bri], [t, p, bri], [bri, p, q]][Math.trunc(h)];
    r = Math.trunc(F(F(rr * 255) + 0.5));
    g = Math.trunc(F(F(gg * 255) + 0.5));
    b = Math.trunc(F(F(bb * 255) + 0.5));
  }
  return (0xff000000 | (r << 16) | (g << 8) | b) | 0;
}
/** Color.RGBtoHSB. */
export function rgbToHsb(r: number, g: number, b: number): [number, number, number] {
  const cmax = Math.max(r, g, b), cmin = Math.min(r, g, b);
  const bri = Math.fround(cmax / 255);
  const sat = cmax !== 0 ? Math.fround((cmax - cmin) / cmax) : 0;
  let hue = 0;
  if (sat !== 0) {
    const rc = Math.fround((cmax - r) / (cmax - cmin)), gc = Math.fround((cmax - g) / (cmax - cmin)), bc = Math.fround((cmax - b) / (cmax - cmin));
    hue = r === cmax ? bc - gc : g === cmax ? Math.fround(2 + rc - bc) : Math.fround(4 + gc - rc);
    hue = Math.fround(hue / 6);
    if (hue < 0) hue = Math.fround(hue + 1);
  }
  return [Math.fround(hue), sat, bri];
}

// ---------------------------------------------------------------------------------------------
// PNG

function readPng(b: Uint8Array): JImage {
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  if (dv.getUint32(0) !== 0x89504e47) throw new Error("not a PNG");
  let p = 8, w = 0, h = 0, depth = 8, ctype = 6, interlace = 0;
  const idat: Uint8Array[] = [];
  let pal: Uint8Array | null = null, trns: Uint8Array | null = null;
  while (p < b.length) {
    const len = dv.getUint32(p), type = String.fromCharCode(...b.subarray(p + 4, p + 8));
    const data = b.subarray(p + 8, p + 8 + len);
    if (type === "IHDR") {
      w = dv.getUint32(p + 8);
      h = dv.getUint32(p + 12);
      depth = data[8];
      ctype = data[9];
      interlace = data[12];
    } else if (type === "PLTE") pal = data;
    else if (type === "tRNS") trns = data;
    else if (type === "IDAT") idat.push(data);
    else if (type === "IEND") break;
    p += 12 + len;
  }
  if (interlace) throw new Error("interlaced PNG");
  const z = new Uint8Array(idat.reduce((s, x) => s + x.length, 0));
  let o = 0;
  for (const x of idat) {
    z.set(x, o);
    o += x.length;
  }
  const raw = inflateRaw(z, 2).out;
  const ch = ctype === 6 ? 4 : ctype === 2 ? 3 : ctype === 4 ? 2 : 1;
  const bpp = Math.max(1, (ch * depth) >> 3);
  const stride = (w * ch * depth + 7) >> 3;
  const img = new JImage(w, h, ctype === 6 || ctype === 4 || trns ? TYPE_INT_ARGB : TYPE_INT_RGB);
  let prev = new Uint8Array(stride);
  for (let y = 0; y < h; y++) {
    const ft = raw[y * (stride + 1)];
    const line = raw.slice(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    for (let i = 0; i < stride; i++) {
      const a = i >= bpp ? line[i - bpp] : 0, up = prev[i], c = i >= bpp ? prev[i - bpp] : 0;
      let v = line[i];
      if (ft === 1) v += a;
      else if (ft === 2) v += up;
      else if (ft === 3) v += (a + up) >> 1;
      else if (ft === 4) {
        const pp = a + up - c, pa = Math.abs(pp - a), pb = Math.abs(pp - up), pc = Math.abs(pp - c);
        v += pa <= pb && pa <= pc ? a : pb <= pc ? up : c;
      }
      line[i] = v & 0xff;
    }
    for (let x = 0; x < w; x++) {
      const sample = (k: number): number => {
        if (depth === 8) return line[x * ch + k];
        if (depth === 16) return line[(x * ch + k) * 2];
        const bit = (x * ch + k) * depth;
        const v = (line[bit >> 3] >> (8 - depth - (bit & 7))) & ((1 << depth) - 1);
        return ctype === 3 ? v : Math.round((v * 255) / ((1 << depth) - 1));
      };
      let r = 0, g = 0, bl = 0, al = 255;
      if (ctype === 6) [r, g, bl, al] = [sample(0), sample(1), sample(2), sample(3)];
      else if (ctype === 2) [r, g, bl] = [sample(0), sample(1), sample(2)];
      else if (ctype === 4) [r, g, bl, al] = [sample(0), sample(0), sample(0), sample(1)];
      else if (ctype === 0) r = g = bl = sample(0);
      else if (ctype === 3) {
        const i = sample(0);
        [r, g, bl] = pal ? [pal[i * 3], pal[i * 3 + 1], pal[i * 3 + 2]] : [0, 0, 0];
        al = trns && i < trns.length ? trns[i] : 255;
      }
      img.px[y * w + x] = ((al << 24) | (r << 16) | (g << 8) | bl) | 0;
    }
    prev = line;
  }
  return img;
}

function writePng(img: JImage): Uint8Array {
  const { w, h } = img;
  const raw = new Uint8Array(h * (w * 4 + 1));
  for (let y = 0; y < h; y++) {
    raw[y * (w * 4 + 1)] = 0;
    for (let x = 0; x < w; x++) {
      const v = img.px[y * w + x], o = y * (w * 4 + 1) + 1 + x * 4;
      raw[o] = (v >>> 16) & 0xff;
      raw[o + 1] = (v >>> 8) & 0xff;
      raw[o + 2] = v & 0xff;
      raw[o + 3] = img.alpha ? (v >>> 24) & 0xff : 255;
    }
  }
  // zlib: header, stored deflate blocks, Adler-32
  let s1 = 1, s2 = 0;
  for (const x of raw) {
    s1 = (s1 + x) % 65521;
    s2 = (s2 + s1) % 65521;
  }
  const def = deflateStored(raw);
  const z = new Uint8Array(2 + def.length + 4);
  z.set([0x78, 0x01]);
  z.set(def, 2);
  new DataView(z.buffer).setUint32(2 + def.length, ((s2 << 16) | s1) >>> 0);
  const chunk = (type: string, data: Uint8Array): Uint8Array => {
    const c = new Uint8Array(12 + data.length);
    const dv = new DataView(c.buffer);
    dv.setUint32(0, data.length);
    for (let i = 0; i < 4; i++) c[4 + i] = type.charCodeAt(i);
    c.set(data, 8);
    dv.setUint32(8 + data.length, crc32(c.subarray(4, 8 + data.length)));
    return c;
  };
  const ihdr = new Uint8Array(13);
  const hv = new DataView(ihdr.buffer);
  hv.setUint32(0, w);
  hv.setUint32(4, h);
  ihdr.set([8, 6, 0, 0, 0], 8);
  const parts = [Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a), chunk("IHDR", ihdr), chunk("IDAT", z), chunk("IEND", new Uint8Array())];
  const out = new Uint8Array(parts.reduce((s, x) => s + x.length, 0));
  let o = 0;
  for (const x of parts) {
    out.set(x, o);
    o += x.length;
  }
  return out;
}

const bytesOf = (a: unknown): Uint8Array => Uint8Array.from((a as JArray).data as ArrayLike<number>, (x) => x & 0xff);

// ---------------------------------------------------------------------------------------------

export function awtGetStatic(owner: string, name: string): unknown {
  if (owner === "java/awt/Color" && Object.hasOwn(NAMED, name)) return new JColor((0xff000000 | NAMED[name]) | 0);
  return NOT_AWT;
}

export function awtStatic(owner: string, name: string, desc: string, a: unknown[], vm: VM): unknown {
  switch (`${owner}.${name}${desc}`) {
    case "java/awt/Color.HSBtoRGB(FFF)I":
      return hsbToRgb(a[0] as number, a[1] as number, a[2] as number);
    case "java/awt/Color.getHSBColor(FFF)Ljava/awt/Color;":
      return new JColor(hsbToRgb(a[0] as number, a[1] as number, a[2] as number));
    case "java/awt/Color.RGBtoHSB(III[F)[F": {
      const v = rgbToHsb(a[0] as number, a[1] as number, a[2] as number);
      const out = (a[3] as JArray | null) ?? new JArray("[F", new Float32Array(3));
      (out.data as Float32Array).set(v);
      return out;
    }
    case "java/awt/Color.decode(Ljava/lang/String;)Ljava/awt/Color;": {
      const t = vm.str(a[0]);
      const n = Number.parseInt(t.replace(/^(#|0x|0X)/, ""), /^(#|0x|0X)/.test(t) ? 16 : 10);
      if (Number.isNaN(n)) vm.throwJava("java/lang/NumberFormatException", t);
      return new JColor((0xff000000 | n) | 0);
    }
    case "javax/imageio/ImageIO.read(Ljava/io/InputStream;)Ljava/awt/image/BufferedImage;":
    case "javax/imageio/ImageIO.read(Ljava/io/File;)Ljava/awt/image/BufferedImage;":
    case "javax/imageio/ImageIO.read(Ljava/net/URL;)Ljava/awt/image/BufferedImage;": {
      let b: Uint8Array;
      if (desc.includes("InputStream")) b = bytesOf(vm.callVirtual(a[0], "readAllBytes", "()[B", []));
      else if (desc.includes("File")) b = bytesOf(libStatic("java/nio/file/Files", "readAllBytes", "(Ljava/nio/file/Path;)[B", [vm.callVirtual(a[0], "toPath", "()Ljava/nio/file/Path;", [])], vm));
      else return null;
      try {
        return readPng(b);
      } catch {
        return null; // ImageIO.read answers null for a format it has no reader for
      }
    }
    case "javax/imageio/ImageIO.write(Ljava/awt/image/RenderedImage;Ljava/lang/String;Ljava/io/OutputStream;)Z": {
      if (vm.str(a[1]).toLowerCase() !== "png") return 0;
      const png = writePng(a[0] as JImage);
      vm.callVirtual(a[2], "write", "([B)V", [new JArray("[B", Int8Array.from(png, (x) => (x << 24) >> 24))]);
      return 1;
    }
    case "javax/imageio/ImageIO.getReaderFormatNames()[Ljava/lang/String;":
    case "javax/imageio/ImageIO.getWriterFormatNames()[Ljava/lang/String;":
      return new JArray("[Ljava/lang/String;", ["png", "PNG"]);
    case "java/awt/GraphicsEnvironment.isHeadless()Z":
      return 1;
    case "java/awt/Desktop.isDesktopSupported()Z":
      return 0;
  }
  return NOT_AWT;
}

export function awtConstruct(owner: string, desc: string, a: unknown[], vm: VM): unknown {
  const fields = GEOM_FIELDS[owner];
  if (fields) {
    if (desc === "()V") return new JGeom(owner, Object.fromEntries(fields.map((k) => [k, 0])));
    if (a.length === fields.length && a.every((x) => typeof x === "number")) return new JGeom(owner, Object.fromEntries(fields.map((k, i) => [k, a[i] as number])));
    if (a.length === 2 && fields.length === 4 && a.every((x) => typeof x === "number")) return new JGeom(owner, { x: 0, y: 0, width: a[0] as number, height: a[1] as number });
    if (a.length === 1 && a[0] instanceof JGeom) return new JGeom(owner, { ...a[0].f });
  }
  switch (`${owner}${desc}`) {
    case "java/awt/Color(III)V":
      return new JColor((0xff000000 | (clamp255(a[0] as number) << 16) | (clamp255(a[1] as number) << 8) | clamp255(a[2] as number)) | 0);
    case "java/awt/Color(IIII)V":
      return new JColor(((clamp255(a[3] as number) << 24) | (clamp255(a[0] as number) << 16) | (clamp255(a[1] as number) << 8) | clamp255(a[2] as number)) | 0);
    case "java/awt/Color(I)V":
      return new JColor((0xff000000 | (a[0] as number)) | 0);
    case "java/awt/Color(IZ)V":
      return new JColor(a[1] ? (a[0] as number) | 0 : (0xff000000 | (a[0] as number)) | 0);
    case "java/awt/Color(FFF)V":
      return new JColor((0xff000000 | (f255(a[0] as number) << 16) | (f255(a[1] as number) << 8) | f255(a[2] as number)) | 0);
    case "java/awt/Color(FFFF)V":
      return new JColor(((f255(a[3] as number) << 24) | (f255(a[0] as number) << 16) | (f255(a[1] as number) << 8) | f255(a[2] as number)) | 0);
    case "java/awt/image/BufferedImage(III)V": {
      const w = a[0] as number, h = a[1] as number;
      if (w <= 0 || h <= 0) vm.throwJava("java/lang/IllegalArgumentException", `Width (${w}) and height (${h}) cannot be <= 0`);
      vm.alloc(w * h * 4);
      return new JImage(w, h, a[2] as number);
    }
  }
  void vm;
  return NOT_AWT;
}

export function awtField(self: unknown, name: string, isGet: boolean, value: unknown): { v: unknown } | null {
  if (!(self instanceof JGeom) || !(name in self.f)) return null;
  if (isGet) return { v: self.f[name] };
  self.f[name] = value as number;
  return { v: undefined };
}

export function awtVirtual(self: unknown, name: string, desc: string, a: unknown[], vm: VM): unknown {
  const key = name + desc;
  if (self instanceof JColor) {
    const c = self.argb;
    switch (key) {
      case "getRGB()I":
        return c;
      case "getRed()I":
        return (c >>> 16) & 0xff;
      case "getGreen()I":
        return (c >>> 8) & 0xff;
      case "getBlue()I":
        return c & 0xff;
      case "getAlpha()I":
        return (c >>> 24) & 0xff;
      case "brighter()Ljava/awt/Color;":
      case "darker()Ljava/awt/Color;": {
        const F = 0.7;
        let r = (c >>> 16) & 0xff, g = (c >>> 8) & 0xff, b = c & 0xff;
        if (name === "darker") [r, g, b] = [Math.max(Math.trunc(r * F), 0), Math.max(Math.trunc(g * F), 0), Math.max(Math.trunc(b * F), 0)];
        else {
          const i = Math.trunc(1 / (1 - F));
          if (!r && !g && !b) [r, g, b] = [i, i, i];
          else {
            if (r > 0 && r < i) r = i;
            if (g > 0 && g < i) g = i;
            if (b > 0 && b < i) b = i;
            [r, g, b] = [Math.min(Math.trunc(r / F), 255), Math.min(Math.trunc(g / F), 255), Math.min(Math.trunc(b / F), 255)];
          }
        }
        return new JColor(((c & 0xff000000) | (r << 16) | (g << 8) | b) | 0);
      }
      case "getRGBComponents([F)[F":
      case "getRGBColorComponents([F)[F":
      case "getComponents([F)[F": {
        const n = name === "getRGBColorComponents" ? 3 : 4;
        const out = (a[0] as JArray | null) ?? new JArray("[F", new Float32Array(n));
        const v = [((c >>> 16) & 0xff) / 255, ((c >>> 8) & 0xff) / 255, (c & 0xff) / 255, ((c >>> 24) & 0xff) / 255];
        (out.data as Float32Array).set(v.slice(0, n));
        return out;
      }
      case "equals(Ljava/lang/Object;)Z":
        return a[0] instanceof JColor && a[0].argb === c ? 1 : 0;
      case "hashCode()I":
        return c;
      case "toString()Ljava/lang/String;":
        return `java.awt.Color[r=${(c >>> 16) & 0xff},g=${(c >>> 8) & 0xff},b=${c & 0xff}]`;
    }
  }
  if (self instanceof JImage) {
    const at = (x: number, y: number) => {
      if (x < 0 || y < 0 || x >= self.w || y >= self.h) vm.throwJava("java/lang/ArrayIndexOutOfBoundsException", "Coordinate out of bounds!");
      return y * self.w + x;
    };
    switch (key) {
      case "getWidth()I":
      case "getWidth(Ljava/awt/image/ImageObserver;)I":
        return self.w;
      case "getHeight()I":
      case "getHeight(Ljava/awt/image/ImageObserver;)I":
        return self.h;
      case "getType()I":
        return self.type;
      case "getRGB(II)I": {
        const v = self.px[at(a[0] as number, a[1] as number)];
        return self.alpha ? v : (v | 0xff000000) | 0;
      }
      case "setRGB(III)V":
        self.px[at(a[0] as number, a[1] as number)] = self.alpha ? (a[2] as number) | 0 : ((a[2] as number) | 0xff000000) | 0;
        return undefined;
      case "getRGB(IIII[III)[I": {
        const [x0, y0, w, h] = a as number[];
        const off = a[5] as number, scan = a[6] as number;
        const out = (a[4] as JArray | null) ?? new JArray("[I", new Int32Array(off + h * scan));
        const d = out.data as Int32Array;
        for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
          const v = self.px[at(x0 + x, y0 + y)];
          d[off + y * scan + x] = self.alpha ? v : (v | 0xff000000) | 0;
        }
        return out;
      }
      case "setRGB(IIII[III)V": {
        const [x0, y0, w, h] = a as number[];
        const d = (a[4] as JArray).data as Int32Array, off = a[5] as number, scan = a[6] as number;
        for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) self.px[at(x0 + x, y0 + y)] = self.alpha ? d[off + y * scan + x] : (d[off + y * scan + x] | 0xff000000) | 0;
        return undefined;
      }
      case "createGraphics()Ljava/awt/Graphics2D;":
      case "getGraphics()Ljava/awt/Graphics;":
        return new JGraphics(self);
      case "getColorModel()Ljava/awt/image/ColorModel;":
        return new JColorModel(self.alpha);
      case "getRaster()Ljava/awt/image/WritableRaster;":
      case "getData()Ljava/awt/image/Raster;":
        return new JRaster(self);
      case "getSubimage(IIII)Ljava/awt/image/BufferedImage;": {
        const [x0, y0, w, h] = a as number[];
        const sub = new JImage(w, h, self.type);
        for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) sub.px[y * w + x] = self.px[at(x0 + x, y0 + y)];
        return sub;
      }
      case "isAlphaPremultiplied()Z":
        return 0;
      case "flush()V":
        return undefined;
      case "getScaledInstance(III)Ljava/awt/Image;": {
        const w = a[0] as number, h = a[1] as number;
        const out = new JImage(w, h, self.type);
        for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) out.px[y * w + x] = self.px[Math.min(self.h - 1, Math.floor((y * self.h) / h)) * self.w + Math.min(self.w - 1, Math.floor((x * self.w) / w))];
        return out;
      }
    }
  }
  if (self instanceof JColorModel) {
    switch (key) {
      case "getNumComponents()I":
        return self.alpha ? 4 : 3;
      case "getNumColorComponents()I":
        return 3;
      case "hasAlpha()Z":
        return self.alpha ? 1 : 0;
      case "getPixelSize()I":
        return self.alpha ? 32 : 24;
      case "isAlphaPremultiplied()Z":
        return 0;
      case "getTransparency()I":
        return self.alpha ? 3 : 1;
    }
  }
  if (self instanceof JRaster) {
    const img = self.img;
    const n = img.alpha ? 4 : 3;
    const comps = (v: number) => [(v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff, (v >>> 24) & 0xff].slice(0, n);
    switch (key) {
      case "getWidth()I":
        return img.w;
      case "getHeight()I":
        return img.h;
      case "getNumBands()I":
        return n;
      case "getPixel(II[I)[I": {
        const out = (a[2] as JArray | null) ?? new JArray("[I", new Int32Array(n));
        (out.data as Int32Array).set(comps(img.px[(a[1] as number) * img.w + (a[0] as number)]));
        return out;
      }
      case "setPixel(II[I)V": {
        const d = (a[2] as JArray).data as Int32Array;
        img.px[(a[1] as number) * img.w + (a[0] as number)] = (((n === 4 ? d[3] : 255) << 24) | (d[0] << 16) | (d[1] << 8) | d[2]) | 0;
        return undefined;
      }
      case "getSample(III)I":
        return comps(img.px[(a[1] as number) * img.w + (a[0] as number)])[a[2] as number] ?? 0;
      case "setSample(IIII)V": {
        const i = (a[1] as number) * img.w + (a[0] as number);
        const c = comps(img.px[i]);
        c[a[2] as number] = a[3] as number;
        img.px[i] = (((n === 4 ? c[3] : 255) << 24) | (c[0] << 16) | (c[1] << 8) | c[2]) | 0;
        return undefined;
      }
    }
  }
  if (self instanceof JGraphics) {
    const img = self.img;
    const fill = (x0: number, y0: number, w: number, h: number, c: number) => {
      for (let y = Math.max(0, y0); y < Math.min(img.h, y0 + h); y++) for (let x = Math.max(0, x0); x < Math.min(img.w, x0 + w); x++) img.px[y * img.w + x] = c;
    };
    switch (key) {
      case "setColor(Ljava/awt/Color;)V":
      case "setPaint(Ljava/awt/Paint;)V":
        if (a[0] instanceof JColor) self.color = a[0].argb;
        return undefined;
      case "getColor()Ljava/awt/Color;":
        return new JColor(self.color);
      case "setBackground(Ljava/awt/Color;)V":
        if (a[0] instanceof JColor) self.background = a[0].argb;
        return undefined;
      case "fillRect(IIII)V":
        fill(a[0] as number, a[1] as number, a[2] as number, a[3] as number, self.color);
        return undefined;
      case "clearRect(IIII)V":
        fill(a[0] as number, a[1] as number, a[2] as number, a[3] as number, self.background);
        return undefined;
      case "drawImage(Ljava/awt/Image;IILjava/awt/image/ImageObserver;)Z":
      case "drawImage(Ljava/awt/Image;IIIILjava/awt/image/ImageObserver;)Z": {
        const src = a[0] as JImage;
        const x0 = a[1] as number, y0 = a[2] as number;
        const w = a.length === 6 ? (a[3] as number) : src.w, h = a.length === 6 ? (a[4] as number) : src.h;
        for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
          const dx = x0 + x, dy = y0 + y;
          if (dx < 0 || dy < 0 || dx >= img.w || dy >= img.h) continue;
          const s = src.px[Math.min(src.h - 1, Math.floor((y * src.h) / h)) * src.w + Math.min(src.w - 1, Math.floor((x * src.w) / w))];
          const sa = src.alpha ? (s >>> 24) & 0xff : 255;
          if (sa === 255) img.px[dy * img.w + dx] = s | (src.alpha ? 0 : 0xff000000);
          else if (sa) {
            const d = img.px[dy * img.w + dx];
            const mix = (sh: number) => Math.round((((s >>> sh) & 0xff) * sa + ((d >>> sh) & 0xff) * (255 - sa)) / 255);
            const da = img.alpha ? Math.min(255, sa + Math.round((((d >>> 24) & 0xff) * (255 - sa)) / 255)) : 255;
            img.px[dy * img.w + dx] = ((da << 24) | (mix(16) << 16) | (mix(8) << 8) | mix(0)) | 0;
          }
        }
        return 1;
      }
      case "dispose()V":
      case "setRenderingHint(Ljava/awt/RenderingHints$Key;Ljava/lang/Object;)V":
      case "setComposite(Ljava/awt/Composite;)V":
      case "setFont(Ljava/awt/Font;)V":
      case "setStroke(Ljava/awt/Stroke;)V":
        return undefined;
    }
  }
  if (self instanceof JGeom) {
    const f = self.f;
    switch (name) {
      case "getX":
        return f.x;
      case "getY":
        return f.y;
      case "getWidth":
        return f.width;
      case "getHeight":
        return f.height;
      case "contains":
        if (desc === "(II)Z" || desc === "(DD)Z") return (a[0] as number) >= f.x && (a[1] as number) >= f.y && (a[0] as number) < f.x + f.width && (a[1] as number) < f.y + f.height ? 1 : 0;
        break;
      case "setLocation":
        if (a.length === 2) [f.x, f.y] = a as number[];
        return undefined;
      case "setSize":
        if (a.length === 2) [f.width, f.height] = a as number[];
        return undefined;
      case "distance":
        if (a.length === 2) return Math.hypot(f.x - (a[0] as number), f.y - (a[1] as number));
        if (a[0] instanceof JGeom) return Math.hypot(f.x - a[0].f.x, f.y - a[0].f.y);
        break;
      case "equals":
        return a[0] instanceof JGeom && a[0].cls === self.cls && Object.keys(f).every((k) => (a[0] as JGeom).f[k] === f[k]) ? 1 : 0;
      case "hashCode":
        return Object.values(f).reduce((h, v) => (Math.imul(h, 31) + (v | 0)) | 0, 7);
      case "toString":
        return `${self.cls.replace(/\//g, ".")}[${Object.entries(f).map(([k, v]) => `${k}=${v}`).join(",")}]`;
    }
  }
  return NOT_AWT;
}

export function awtClasses(v: object): string[] | undefined {
  if (v instanceof JColor) return ["java/awt/Color", "java/awt/Paint", "java/awt/Transparency", "java/io/Serializable"];
  if (v instanceof JImage) return ["java/awt/image/BufferedImage", "java/awt/Image", "java/awt/image/RenderedImage", "java/awt/image/WritableRenderedImage", "java/awt/Transparency"];
  if (v instanceof JGraphics) return ["java/awt/Graphics2D", "java/awt/Graphics"];
  if (v instanceof JColorModel) return ["java/awt/image/DirectColorModel", "java/awt/image/ColorModel", "java/awt/Transparency"];
  if (v instanceof JRaster) return ["java/awt/image/WritableRaster", "java/awt/image/Raster"];
  if (v instanceof JGeom) {
    const sup: Record<string, string[]> = {
      "java/awt/Rectangle": ["java/awt/geom/Rectangle2D", "java/awt/geom/RectangularShape", "java/awt/Shape"],
      "java/awt/Point": ["java/awt/geom/Point2D"],
      "java/awt/geom/Point2D$Float": ["java/awt/geom/Point2D"],
      "java/awt/geom/Point2D$Double": ["java/awt/geom/Point2D"],
      "java/awt/Dimension": ["java/awt/geom/Dimension2D"],
    };
    return [v.cls, ...(sup[v.cls] ?? []), "java/lang/Cloneable", "java/io/Serializable"];
  }
  return undefined;
}
