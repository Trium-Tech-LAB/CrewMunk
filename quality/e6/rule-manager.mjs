// D16 (owner: "Refuser à l'auteur"): a decision rule governs a plan only when a manager other
// than the plan author set it. Recipes with a single manager lend another member
// project.manage_workflow for the rule command alone, so no extra manager shows elsewhere.
const right = "project.manage_workflow";

export async function asRuleManager(pool, projectId, userId, command) {
  const lent = await pool.query(
    "INSERT INTO project_capabilities(project_id,user_id,capability) VALUES($1,$2,$3) ON CONFLICT DO NOTHING",
    [projectId, userId, right],
  );
  try {
    return await command();
  } finally {
    // Only a right lent here is taken back; a manager keeps their own.
    if (lent.rowCount)
      await pool.query(
        "DELETE FROM project_capabilities WHERE project_id=$1 AND user_id=$2 AND capability=$3",
        [projectId, userId, right],
      );
  }
}
