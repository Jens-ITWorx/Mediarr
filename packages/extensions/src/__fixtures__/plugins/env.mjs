// Windows always injects a few system variables (PATH, SYSTEMROOT, ...); none of Mediarr's may leak.
export function plan(context) {
  const keys = Object.keys(process.env).filter((key) => key.startsWith("MEDIARR_"));
  return keys.length === 0
    ? []
    : [{ kind: "job", type: "media.analyze", payload: { paths: [context.importedFiles[0]] }, leaked: keys }];
}
