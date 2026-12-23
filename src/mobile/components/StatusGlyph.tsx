import { StatusGlyphCore } from "../../components/shared/NodeStatusGlyph";
import type { StatusGlyphShape } from "../../lib/status";

export function StatusGlyph({ shape, color, size = 22 }: { shape: StatusGlyphShape; color: string; size?: number }) {
  return (
    <svg
      data-testid="status-glyph"
      data-shape={shape}
      width={size}
      height={size}
      viewBox="5 5 14 14"
      aria-hidden="true"
      focusable="false"
      style={{ color, flexShrink: 0 }}
    >
      <StatusGlyphCore shape={shape} className="" />
    </svg>
  );
}
