// The projects, and the form that adds one (PRD-03).
import type { Project } from "@tandem/host/protocol";
import { useState } from "react";
import type { HostClient } from "../host/client";

type Props = {
  client: HostClient;
  // Undefined until the projects are known.
  projects: Project[] | undefined;
  selected: string | undefined;
  onSelect(projectId: string): void;
  onAdded(project: Project): void;
};

export function ProjectList({ client, projects, selected, onSelect, onAdded }: Props) {
  const [path, setPath] = useState("");
  const [adding, setAdding] = useState(false);
  const [failure, setFailure] = useState<string>();
  const canAdd = projects !== undefined && !adding && path.trim() !== "";

  async function add(): Promise<void> {
    if (!canAdd) return;
    setAdding(true);
    setFailure(undefined);
    try {
      onAdded(await client["projects.add"]({ repoPath: path.trim() }));
      setPath("");
    } catch (error) {
      setFailure(`Not added: ${error instanceof Error ? error.message : String(error)}`);
    }
    setAdding(false);
  }

  return (
    <section className="projects">
      <h2 id="projects-heading">Projects</h2>
      <ul aria-labelledby="projects-heading">
        {projects?.map((project) => (
          <li key={project.id}>
            <button
              type="button"
              className="row"
              title={project.repoPath}
              aria-current={project.id === selected ? "true" : undefined}
              onClick={() => onSelect(project.id)}
            >
              <span className="row-title">{project.name}</span>
            </button>
          </li>
        ))}
      </ul>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          void add();
        }}
      >
        <label>
          <span>Repository path</span>
          <input
            type="text"
            value={path}
            readOnly={adding}
            spellCheck={false}
            autoCapitalize="off"
            autoCorrect="off"
            onChange={(event) => setPath(event.target.value)}
          />
        </label>
        {failure === undefined ? null : (
          <p className="problem" role="alert">
            {failure}
          </p>
        )}
        <button type="submit" disabled={!canAdd}>
          Add project
        </button>
      </form>
    </section>
  );
}
