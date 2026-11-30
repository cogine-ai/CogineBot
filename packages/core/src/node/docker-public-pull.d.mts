export function retryPublicImagePull<T>(
  output: string,
  options: {
    cwd: string;
    env: NodeJS.ProcessEnv;
    imageArgs: string[];
    imagesFromOutput?: (output: string) => string[];
    signal?: AbortSignal;
  },
  run: (args: string[]) => Promise<{ ok: boolean; output: string }>,
  retry: (env: Record<string, string>) => Promise<T>,
): Promise<T | null>;
