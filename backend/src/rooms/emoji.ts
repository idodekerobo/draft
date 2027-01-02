// One whole emoji, fully qualified, so the same heart cannot be stored two ways.
// Built from a string and kept out of core, so an old browser never has to parse the v flag.
const ONE_EMOJI = new RegExp("^\\p{RGI_Emoji}$", "v");

export const isEmoji = (value: string): boolean => ONE_EMOJI.test(value);
