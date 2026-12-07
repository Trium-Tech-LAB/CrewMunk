import type { ProjectDto } from "@crewmunk/contracts";
import { t } from "./i18n";

/** Effective rights read from the project capabilities only; displayed roles never grant them. */
export function SettingsAccess({ solo, project }: { solo: boolean; project: ProjectDto }) {
  // D11: the solo owner holds every right offered locally, so the list says nothing.
  if (solo) return null;
  return (
    <section className="work-section" aria-labelledby="rights-title">
      <h3 id="rights-title">{t("rights.title")}</h3>
      <p className="hint">{t("rights.hint")}</p>
      <ul>
        {project.capabilities.map((capability) => (
          <li key={capability}>{t(`capability.${capability}`)}</li>
        ))}
      </ul>
    </section>
  );
}
