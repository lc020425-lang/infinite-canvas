import { Component, type ErrorInfo, type ReactNode } from "react";

type MarkdownErrorBoundaryProps = {
    content: string;
    children: ReactNode;
};

type MarkdownErrorBoundaryState = {
    hasError: boolean;
};

const MARKDOWN_SYNTAX_RE = /(?:^|\n)\s*(?:#{1,6}\s|[-*+]\s|\d+\.\s|>\s|```|~~~|\|)|[*_`~]|\[[^\]]+\]\([^)]+\)|https?:\/\/|<\/?[a-z][\w-]*[\s>]/i;

export function hasMarkdownSyntax(text: string): boolean {
    return MARKDOWN_SYNTAX_RE.test(text);
}

/** 捕获 Markdown/代码高亮组件（如 Streamdown/Shiki）的兼容性或解析异常并回退为纯文本展示。 */
export class MarkdownErrorBoundary extends Component<MarkdownErrorBoundaryProps, MarkdownErrorBoundaryState> {
    override state: MarkdownErrorBoundaryState = { hasError: false };

    static getDerivedStateFromError(): MarkdownErrorBoundaryState {
        return { hasError: true };
    }

    override componentDidCatch(error: Error, info: ErrorInfo) {
        console.error("[markdown] render fallback", error, info.componentStack);
    }

    override componentDidUpdate(prevProps: MarkdownErrorBoundaryProps) {
        if (this.state.hasError && prevProps.content !== this.props.content) {
            this.setState({ hasError: false });
        }
    }

    override render() {
        if (this.state.hasError) {
            return (
                <pre className="m-0 whitespace-pre-wrap break-words font-sans text-sm leading-relaxed">
                    {this.props.content}
                </pre>
            );
        }
        return this.props.children;
    }
}
