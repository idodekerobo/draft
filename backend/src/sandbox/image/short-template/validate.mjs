const text = (value, max) => typeof value === "string" && value.trim().length > 0 && value.length <= max;
const optional = (value, max) => value === undefined || text(value, max);

/** Every problem with the input, in words an agent can act on. Empty when it can render. */
export function problems(input) {
  if (typeof input !== "object" || input === null || Array.isArray(input)) return ["The input must be a JSON object."];
  const found = [];
  if (!text(input.title, 120)) found.push("title is required, up to 120 characters.");
  if (!optional(input.kicker, 60)) found.push("kicker must be text, up to 60 characters.");
  const scenes = input.scenes;
  if (!Array.isArray(scenes) || scenes.length < 3 || scenes.length > 6) return [...found, "scenes must be a list of 3 to 6 scenes."];
  scenes.forEach((scene, index) => {
    const at = `scenes[${index}]`;
    if (typeof scene !== "object" || scene === null) return found.push(`${at} must be an object.`);
    if (scene.seconds !== undefined && !(typeof scene.seconds === "number" && scene.seconds >= 2 && scene.seconds <= 12)) found.push(`${at}.seconds must be 2 to 12.`);
    if (scene.kind === "statement" || scene.kind === "list") {
      if (!text(scene.heading, 140)) found.push(`${at}.heading is required, up to 140 characters.`);
    }
    if (scene.kind === "list") {
      if (!Array.isArray(scene.items) || scene.items.length < 1 || scene.items.length > 5 || !scene.items.every((item) => text(item, 120))) found.push(`${at}.items must be 1 to 5 lines, up to 120 characters each.`);
    } else if (scene.kind === "stat") {
      if (!text(scene.value, 12)) found.push(`${at}.value is required, up to 12 characters.`);
      if (!text(scene.label, 100)) found.push(`${at}.label is required, up to 100 characters.`);
    } else if (scene.kind !== "statement") found.push(`${at}.kind must be statement, list or stat.`);
    if (!optional(scene.body, 220)) found.push(`${at}.body must be text, up to 220 characters.`);
  });
  return found;
}
