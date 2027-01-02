"use client";

import { EmojiPicker, type EmojiData, type SkinTone } from "frimousse";
import { Apple, Car, Flag, Lightbulb, PawPrint, Shapes, Smile, Trophy, User } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { Skeleton, SkeletonRegion } from "../loading/Skeleton";
import { loadEmojiData } from "./emoji-data";
import { Overlay, isPhone } from "./Overlay";
import { frequentEmoji, saveSkinTone, savedSkinTone } from "./reactions";

const CATEGORY_ICONS: Record<number, typeof Smile> = { 0: Smile, 1: User, 3: PawPrint, 4: Apple, 5: Car, 6: Trophy, 7: Lightbulb, 8: Shapes, 9: Flag };

function Picker({ phone, onPick }: { phone: boolean; onPick: (emoji: string) => void }) {
  const columns = phone ? 8 : 9;
  const viewport = useRef<HTMLDivElement>(null);
  const [data, setData] = useState<EmojiData | null>(null);
  const [search, setSearch] = useState("");
  const [active, setActive] = useState(0);
  const frequent = useMemo(frequentEmoji, []);
  useEffect(() => { void loadEmojiData().then(setData).catch(() => {}); }, []);
  const sizes = useMemo(() => data?.categories.map((category) => ({ ...category, count: data.emojis.filter((entry) => entry.category === category.index).length })).filter((category) => category.count > 0) ?? [], [data]);

  // The list draws only the rows in view, so a section's position comes from the row and heading heights.
  const offsets = () => {
    const row = viewport.current?.querySelector<HTMLElement>("[frimousse-row]")?.offsetHeight ?? 0;
    const heading = viewport.current?.querySelector<HTMLElement>("[frimousse-category-header]")?.offsetHeight ?? 0;
    let top = 0;
    return sizes.map((category) => {
      const at = top;
      top += heading + Math.ceil(category.count / columns) * row;
      return at;
    });
  };

  return (
    <EmojiPicker.Root className="ui-emoji" columns={columns} resolveEmojiData={loadEmojiData} skinTone={savedSkinTone() as SkinTone} onEmojiSelect={(picked) => onPick(picked.emoji)}>
      <div className="ui-emoji__top">
        <EmojiPicker.Search className="ui-input ui-emoji__search" placeholder="Search emoji" aria-label="Search emoji" autoFocus={!phone}
          onChange={(event) => setSearch(event.target.value)} />
        <EmojiPicker.SkinTone>
          {({ skinTone, setSkinTone, skinToneVariations }) => (
            <button type="button" className="ui-emoji__tone" aria-label="Change skin tone" title="Skin tone" onClick={() => {
              const next = skinToneVariations[(skinToneVariations.findIndex((entry) => entry.skinTone === skinTone) + 1) % skinToneVariations.length]!.skinTone;
              setSkinTone(next);
              saveSkinTone(next);
            }}>{skinToneVariations.find((entry) => entry.skinTone === skinTone)?.emoji ?? "✋"}</button>
          )}
        </EmojiPicker.SkinTone>
      </div>
      {!search && (
        <div className="ui-emoji__frequent" role="group" aria-label="Frequently used">
          <span className="ui-emoji__heading">Frequently used</span>
          <div style={{ gridTemplateColumns: `repeat(${columns}, 1fr)` }}>
            {frequent.map((emoji) => <button key={emoji} type="button" className="ui-emoji__cell" onClick={() => onPick(emoji)}>{emoji}</button>)}
          </div>
        </div>
      )}
      <EmojiPicker.Viewport ref={viewport} className="ui-emoji__viewport" onScroll={(event) => {
        const at = event.currentTarget.scrollTop + 1;
        setActive(Math.max(0, offsets().findLastIndex((offset) => offset <= at)));
      }}>
        <EmojiPicker.Loading>
          <SkeletonRegion label="Loading emoji" className="ui-emoji__skeleton">
            {Array.from({ length: columns * 4 }, (_, cell) => <Skeleton key={cell} width={24} />)}
          </SkeletonRegion>
        </EmojiPicker.Loading>
        <EmojiPicker.Empty className="ui-emoji__note">No emoji found.</EmojiPicker.Empty>
        <EmojiPicker.List className="ui-emoji__list" components={{
          CategoryHeader: ({ category, ...props }) => <div {...props} className="ui-emoji__heading">{category.label}</div>,
          Row: ({ children, ...props }) => <div {...props} className="ui-emoji__row">{children}</div>,
          Emoji: ({ emoji, ...props }) => <button {...props} type="button" className="ui-emoji__cell">{emoji.emoji}</button>,
        }} />
      </EmojiPicker.Viewport>
      {!search && (
        <div className="ui-emoji__categories" role="toolbar" aria-label="Emoji categories">
          {sizes.map((category, index) => {
            const Icon = CATEGORY_ICONS[category.index] ?? Smile;
            return (
              <button key={category.index} type="button" aria-label={category.label} title={category.label} aria-pressed={index === active}
                onClick={() => { if (viewport.current) viewport.current.scrollTop = offsets()[index]!; setActive(index); }}>
                <Icon size={18} aria-hidden="true" />
              </button>
            );
          })}
        </div>
      )}
    </EmojiPicker.Root>
  );
}

export function ReactionPicker({ anchor, onPick, onClose }: { anchor: DOMRect | null; onPick: (emoji: string) => void; onClose: () => void }) {
  const phone = isPhone();
  return (
    <Overlay label="Choose an emoji" anchor={anchor} sheet={phone} onClose={onClose}>
      <Picker phone={phone} onPick={onPick} />
    </Overlay>
  );
}
