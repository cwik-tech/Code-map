// Tiny token estimator helper shared by Rust indexing without creating circular imports.
export const estimatedTokens = (text) => Math.ceil(Buffer.byteLength(text, 'utf8') / 4);
