import Markdown, { type Components } from "react-markdown";
import rehypeSanitize from "rehype-sanitize";
import remarkGfm from "remark-gfm";

const components: Components = {
  // Links leave the app in a new tab, without handing it a reference back.
  a: ({ href, title, children }) => (
    <a href={href} title={title} target="_blank" rel="noopener noreferrer nofollow">
      {children}
    </a>
  ),
};

/**
 * Card descriptions and comments (RF-06, RF-09). Raw HTML is dropped (`skipHtml`), URLs go through
 * react-markdown's safe transform (no `javascript:`), and rehype-sanitize (GitHub's schema) checks
 * the final tree, so plugins can't sneak anything in. Works in Server and Client Components.
 */
export function MarkdownView({ children, className }: { children: string; className?: string }) {
  return (
    <div className={`markdown ${className ?? ""}`}>
      <Markdown
        skipHtml
        remarkPlugins={[remarkGfm]}
        rehypePlugins={[rehypeSanitize]}
        components={components}
      >
        {children}
      </Markdown>
    </div>
  );
}
