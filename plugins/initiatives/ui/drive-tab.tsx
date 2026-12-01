import { useState } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { queries, queryKeys, useApi } from "./queries";
import { refresh } from "./query";
import { humanSize, type DriveChange, UPLOAD_MAX_BYTES } from "../shared/drive";
function Editor({ id, path }: { id: string; path: string }) {
  const api = useApi(),
    c = useQueryClient(),
    file = useQuery(queries.file(api, id, path));
  const [edit, setEdit] = useState<{ base: string | null; text: string } | null>(null),
    [conflict, setConflict] = useState(false);
  const save = useMutation({
    mutationFn: () => api.call("driveSave", { projectId: id, path, ...edit! }),
    onSuccess: (r) => {
      if ("saved" in r) {
        c.setQueryData(queryKeys.file(id, path), r.saved);
        setEdit(null);
        setConflict(false);
        refresh(c, queryKeys.drive(id));
      } else {
        setConflict(true);
        if (r.conflict) c.setQueryData(queryKeys.file(id, path), r.conflict);
      }
    },
  });
  return (
    <article>
      <header>
        <strong>{path}</strong>
        <a
          href={
            "/api/v1/plugins/initiatives/http/drive/raw?" +
            new URLSearchParams({ projectId: id, path, download: "1" })
          }
        >
          Download
        </a>
      </header>
      {file.data?.text != null && (
        <>
          <textarea
            aria-label="File contents"
            value={edit?.text ?? file.data.text}
            onChange={(e) => setEdit({ base: edit?.base ?? file.data!.version, text: e.target.value })}
          />
          <button disabled={!edit || conflict || save.isPending} onClick={() => save.mutate()}>
            Save
          </button>
        </>
      )}
      {conflict && (
        <div role="alert">
          The file changed on disk.<pre>{file.data?.text}</pre>
          <button
            onClick={() => {
              setConflict(false);
              setEdit(null);
              void file.refetch();
            }}
          >
            Load current version
          </button>
        </div>
      )}
      {(file.error ?? save.error)?.message}
    </article>
  );
}
export function DriveTab({ id }: { id: string }) {
  const api = useApi(),
    c = useQueryClient(),
    list = useQuery(queries.drive(api, id)),
    [filter, setFilter] = useState(""),
    [selected, setSelected] = useState(""),
    [path, setPath] = useState("");
  const mutate = useMutation({
    mutationFn: async (change: DriveChange | "file" | File) => {
      if (change === "file") {
        const result = await api.call("driveSave", { projectId: id, path, text: "", base: null });
        if ("conflict" in result) throw Error("File already exists");
        setSelected(path);
      } else if (change instanceof File) {
        if (change.size > UPLOAD_MAX_BYTES) throw Error("Upload exceeds 25 MB");
        const base64 = await new Promise<string>((resolve, reject) => {
          const reader = new FileReader();
          reader.onerror = () => reject(reader.error);
          reader.onload = () => resolve(String(reader.result).split(",")[1]);
          reader.readAsDataURL(change);
        });
        await api.call("driveChange", {
          projectId: id,
          change: { kind: "upload", path: change.name, base64, replace: false },
        });
      } else {
        await api.call("driveChange", { projectId: id, change });
        if (change.kind === "move") setSelected(change.to);
        if (change.kind === "delete") setSelected("");
      }
    },
    onSuccess: () => {
      setPath("");
      refresh(c, queryKeys.drive(id));
    },
  });
  return (
    <>
      <header>
        <input
          aria-label="Filter files"
          placeholder="Filter files"
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
        />
        <label>
          Upload{" "}
          <input
            type="file"
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) mutate.mutate(f);
            }}
          />
        </label>
      </header>
      <input
        aria-label="File or folder path"
        placeholder="File or folder path"
        value={path}
        onChange={(e) => setPath(e.target.value)}
      />
      <button disabled={!path} onClick={() => mutate.mutate("file")}>
        New file
      </button>
      <button disabled={!path} onClick={() => mutate.mutate({ kind: "mkdir", path })}>
        New folder
      </button>
      {list.data?.entries
        .filter((e) => e.path.includes(filter))
        .map((e) => (
          <button className="row" key={e.path} onClick={() => setSelected(e.path)}>
            {e.path}
            {e.kind === "dir" ? "/" : " · " + humanSize(e.size)}
          </button>
        ))}
      {selected && (
        <>
          <button disabled={!path} onClick={() => mutate.mutate({ kind: "move", from: selected, to: path })}>
            Rename to path
          </button>
          <button
            onClick={() => {
              if (window.confirm("Delete " + selected + "?")) mutate.mutate({ kind: "delete", path: selected });
            }}
          >
            Delete
          </button>
          {list.data?.entries.find((e) => e.path === selected)?.kind === "file" && (
            <Editor key={selected} id={id} path={selected} />
          )}
        </>
      )}
      {(mutate.error ?? list.error)?.message}
    </>
  );
}
