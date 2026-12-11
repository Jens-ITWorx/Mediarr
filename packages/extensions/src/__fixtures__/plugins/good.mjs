export function plan(context) {
  return [{ kind: "job", type: "media.analyze", payload: { paths: [context.importedFiles[0]] } }];
}
