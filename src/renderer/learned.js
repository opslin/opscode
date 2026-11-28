// Reuse the Knowledge view's rows and buttons in both themes.
export function learnedRows(h, lessons, workspaceId, call) {
  return [
    h("p", { class: "ov-note" }, "Learned"),
    ...lessons.map((l) => h("div", { class: "ov-draft", dataset: { lesson: l.id } },
      h("span", { class: "ov-draft-text" }, l.text,
        h("span", { class: "ov-muted" }, ` · ${l.kind} · ${l.all ? "all projects" : "this project"} · seen ${l.seen} · used ${l.used}`)),
      h("button", { class: "btn btn-ghost btn-sm", type: "button", onclick: () => call("lessons.delete", { id: l.id }) }, "Delete"))),
    h("button", { class: "ov-link", type: "button", onclick: () => call("lessons.reflect", { workspace_id: workspaceId }, "Lessons updated.") }, "Reflect now"),
  ];
}
