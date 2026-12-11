export function plan() {
  return [{ kind: "job", type: "library.delete", payload: { paths: ["/media/everything"] } }];
}
