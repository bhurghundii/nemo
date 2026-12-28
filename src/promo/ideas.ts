/** Cheap creative steps without any video: pitch concepts, then reshape one. */
import { dirname } from 'node:path';
import type { AskResult, Brain } from './brain.js';
import { describeOwnAssets, previews, type OwnAsset } from './assets.js';
import type { RepoContext } from './context.js';
import { array, object, str } from './plan.js';

export const PURPOSES = ['marketing', 'instructional'] as const;
export type Purpose = (typeof PURPOSES)[number];

export interface Idea {
  title: string;
  /** What the first seconds show. */
  hook: string;
  /** What happens, start to finish. */
  story: string;
  look: string;
}

const IDEA_SCHEMA = object({ title: str, hook: str, story: str, look: str });
const IDEAS_SCHEMA = object({ ideas: array(IDEA_SCHEMA) });

const PURPOSE_BRIEF: Record<Purpose, string> = {
  marketing: 'a marketing video. It has to stop someone scrolling, make them want the product and leave them knowing its name.',
  instructional: 'an instructional video. Someone who has never used this must be able to do the task after watching. Each idea teaches one complete workflow from the notes, in order, and may use any creative device that makes the steps easier to follow.',
};

interface IdeaOptions {
  brain: Brain;
  repo: string;
  context: RepoContext;
  purpose: Purpose;
  directions: string;
  /** The user's own files, to build ideas around. */
  ownAssets?: OwnAsset[];
  onUsage: (r: AskResult<unknown>) => void;
}

const rules = `Use only features, names and steps found in the notes; never invent claims, numbers or customers. The video is animated from code, with no camera footage or screen capture, so every idea must work as motion graphics and a rebuilt interface. Write plainly: the client reads this in a terminal. Title under 6 words, hook and look one sentence each, story 2 to 4 sentences.`;

const setup = (o: IdeaOptions) => `You are pitching ${PURPOSE_BRIEF[o.purpose]}

<notes_from_the_codebase>
${JSON.stringify(o.context, null, 2)}
</notes_from_the_codebase>

<client_directions>
${o.directions || '(none; surprise them)'}
</client_directions>
${describeOwnAssets(o.ownAssets ?? [], !o.brain.readsFiles)}`;

/** Let the model see the user's files, by attachment or by opening them. */
const vision = (o: IdeaOptions) => {
  const files = previews(o.ownAssets ?? []);
  if (files.length === 0) return {};
  if (o.brain.readsFiles) return { addDirs: [dirname(files[0])] };
  return o.brain.sees ? { images: files } : {};
};

export async function brainstorm(o: IdeaOptions & { count: number; seen: Idea[] }): Promise<Idea[]> {
  const answer = await o.brain.ask<{ ideas: Idea[] }>({
    cwd: o.repo, schema: IDEAS_SCHEMA, ...vision(o),
    prompt: `${setup(o)}${o.seen.length ? `\nAlready pitched, so go somewhere new: ${o.seen.map((i) => `"${i.title}" (${i.hook})`).join('; ')}\n` : ''}
Pitch ${o.count} ideas that differ in premise, structure and visual world, not just in style. The notes hold what you need, so answer without opening any code. ${rules}`,
  });
  o.onUsage(answer);
  if (answer.data.ideas.length === 0) throw new Error('The model came back with no ideas.');
  return answer.data.ideas.slice(0, o.count);
}

export async function refineIdea(o: IdeaOptions & { idea: Idea; feedback: string }): Promise<Idea> {
  const answer = await o.brain.ask<Idea>({
    cwd: o.repo, schema: IDEA_SCHEMA, ...vision(o),
    prompt: `${setup(o)}
<concept>
${JSON.stringify(o.idea, null, 2)}
</concept>

<client_feedback>
${o.feedback}
</client_feedback>

Rewrite the concept to act on the feedback, and keep whatever it does not touch. The notes hold what you need, so answer without opening any code. ${rules}`,
  });
  o.onUsage(answer);
  return answer.data;
}
