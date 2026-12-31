import type { ImageEdit } from "@rakazo/contracts";
import type { RefObject } from "react";
import { createContext } from "react";

// Only the screen key travels via navigation. Notes stay in memory until the viewer mounts.
export type ImagePreview = {
  key: string;
  artifactId: string;
  messageId?: string;
  marks?: ImageEdit[];
  onSent: () => void;
};

export const ImagePreviewContext = createContext<RefObject<ImagePreview | null> | null>(null);
