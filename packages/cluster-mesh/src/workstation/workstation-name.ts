/** Choose a public label from ordinary words. Never forward arbitrary local
 * text, an automatically supplied enrolment name or the machine hostname. */
const names = new Set<string>();
for (const noun of ['Desk', 'Desktop', 'Laptop', 'Office', 'Studio', 'Workshop']) {
  names.add(noun);
  for (const adjective of ['Blue', 'Green', 'Red', 'Yellow', 'Home', 'Work']) {
    names.add(`${adjective} ${noun}`);
  }
}
for (const noun of ['Atelier', 'Bureau', 'Ordinateur', 'Portable', 'Studio']) {
  names.add(noun);
  for (const adjective of ['bleu', 'vert', 'rouge', 'jaune']) {
    names.add(`${noun} ${adjective}`);
  }
}

export function workstationName(choice: string | undefined, enrolment: {
  nodeId: string; tenantId: string; meshId: string; enrolmentRef: string;
}): string | undefined {
  if (!choice || !names.has(choice)) return;
  const ids = [enrolment.nodeId, enrolment.tenantId, enrolment.meshId, enrolment.enrolmentRef];
  if (ids.some(id => choice.toLowerCase() === id.toLowerCase())) return;
  return choice;
}
