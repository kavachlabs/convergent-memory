/** Vite/Vitest `?raw` and `?inline` imports (tests read index.html and styles.css as text). */
declare module "*?raw" {
  const text: string;
  export default text;
}
declare module "*?inline" {
  const text: string;
  export default text;
}
