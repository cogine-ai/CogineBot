declare module "linkify-it" {
  interface LinkifyItInstance {
    set(options: { fuzzyLink?: boolean; fuzzyEmail?: boolean; fuzzyIP?: boolean }): this;
    add(schema: string, definition: null | { validate(text: string, pos: number): number }): this;
    testSchemaAt(text: string, schema: string, pos: number): number;
    onCompile(this: { re: { src_ZPCc: string } }): void;
    match(
      text: string,
    ): Array<{ index: number; lastIndex: number; raw: string; url: string }> | null;
  }

  interface LinkifyItConstructor {
    new (): LinkifyItInstance;
  }

  const LinkifyIt: LinkifyItConstructor;
  export default LinkifyIt;
}
