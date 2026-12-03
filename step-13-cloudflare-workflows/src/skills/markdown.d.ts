/** Skill files (*.md), bundled into the Worker as text by the "Text" rule in wrangler.jsonc. */
declare module "*.md" {
  const text: string;
  export default text;
}
