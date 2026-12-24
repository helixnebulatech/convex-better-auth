import { defineConfig } from "fumadocs-mdx/config";

// Options of every collection, see https://fumadocs.dev/docs/mdx/global. The
// collections are defined in lib/source.ts.
export default defineConfig({
  mdxOptions: {
    remarkCodeTabOptions: {
      parseMdx: true,
    },
  },
});
