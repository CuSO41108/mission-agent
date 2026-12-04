import { defineConfig, externalizeDepsPlugin } from "electron-vite";
import react from "@vitejs/plugin-react";
import tsconfigPaths from "vite-tsconfig-paths";

export default defineConfig(({ command, mode }) => {
  const isDev = command === "serve" || mode === "development";

  return {
    main: {
      plugins: [externalizeDepsPlugin(), tsconfigPaths()],
      build: {
        rollupOptions: {
          input: {
            index: "src/main/index.ts",
          },
        },
      },
    },
    preload: {
      plugins: [externalizeDepsPlugin(), tsconfigPaths()],
      build: {
        rollupOptions: {
          input: {
            index: "src/preload/index.ts",
          },
          output: {
            format: "cjs",
            entryFileNames: "[name].cjs",
          },
        },
      },
    },
    renderer: {
      root: "src/renderer",
      plugins: [
        react(
          isDev
            ? {
                babel: {
                  plugins: ["react-dev-locator"],
                },
              }
            : undefined,
        ),
        tsconfigPaths(),
      ],
      build: {
        rollupOptions: {
          input: {
            index: "src/renderer/index.html",
          },
        },
      },
    },
  };
});
