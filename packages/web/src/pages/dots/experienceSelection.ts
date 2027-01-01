// SPDX-License-Identifier: GPL-3.0-or-later
export type ExperienceProject = { id: string; name: string; unavailable?: boolean };
/** A billing confirmation also binds the project scope shown to the owner. */
export function sameExperienceProjects(shown: readonly ExperienceProject[], current: readonly ExperienceProject[]) {
  return JSON.stringify(shown.map(project => [project.id, project.name, !!project.unavailable]).sort()) === JSON.stringify(current.map(project => [project.id, project.name, !!project.unavailable]).sort());
}
export function initialExperienceProject(projects: readonly ExperienceProject[], taskReference: boolean): string | undefined {
  return !taskReference && projects.length === 1 && !projects[0]?.unavailable ? projects[0]!.id : undefined;
}
