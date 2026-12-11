export function plan() {
  return [{ kind: "job", type: "media.analyze", payload: { paths: ["/etc/passwd"] } }];
}
