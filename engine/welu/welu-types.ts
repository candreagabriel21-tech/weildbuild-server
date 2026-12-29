// ═══════════════════════════════════════════════════════════════════
// WeLua - shared types + the API reference shown in the code editor
// ═══════════════════════════════════════════════════════════════════
// WeLua is WeildBuild's scripting language: real Lua plus a `welu` API
// that talks to the world (parts, players, inventory, effects, camera).
// Scripts are plain {id, name, code, enabled} records stored per part
// (StudioPart.weluScripts) and on the game (gameWeluScripts).

export interface WeluScript {
  id: string;
  name: string;
  code: string;
  enabled: boolean;
}

export function createWeluScript(name?: string): WeluScript {
  return {
    id: `welu_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`,
    name: name || 'Script',
    code: [
      '-- WeLua 2 script',
      '-- This runs when the game starts.',
      '',
      'wb.onStart(function()',
      '  wb.message("Hello from WeLua 2!", 3)',
      'end)',
      '',
    ].join('\n'),
    enabled: true,
  };
}

// ─── API reference (rendered by the Code editor's WeLua tab) ───

export interface WeluApiEntry {
  signature: string;
  description: string;
  /** 'events' | 'parts' | 'player' | 'world' | 'items' | 'util' */
  group: 'events' | 'parts' | 'player' | 'world' | 'items' | 'util';
}

export const WELU_API_REFERENCE: WeluApiEntry[] = [
  { group: 'events', signature: 'wb.input.keys.w / .px / .py / .down', description: 'Keys held and mouse position, on the player’s own screen.' },
  { group: 'util', signature: 'wb.save(name, value) / wb.load(name)', description: 'Remember text, numbers or true/false for this player in this game.' },
  { group: 'world', signature: 'wb.* (everything welu.* does)', description: 'wb is the new name. Every part, player and event call below also works as wb.something.' },
  { group: 'parts', signature: 'wb.box(parent, w, h, d, color, x, y, z)', description: 'Decoration: a box with no collision. Use wb.create for solid parts.' },
  { group: 'parts', signature: 'wb.mesh(parent, wb.geo(kind, numbers), wb.mat(color), x, y, z)', description: 'Custom shapes: box, cyl, sphere, torus, dodeca, icosa, plane, lathe, extrude, tris.' },
  { group: 'parts', signature: 'node:pos / :rot / :size / :show / :setParent / :remove', description: 'Move or change a decoration (rotation in radians).' },
  { group: 'events', signature: 'wb.onUpdate(fn(dt, time))', description: 'Run fn every frame.' },
  { group: 'world', signature: 'wb.hud.text / button / bar / panel / image(id, {..})', description: 'Screen UI. Listen with wb.on("click:id", fn).' },
  { group: 'util', signature: 'use("name")', description: 'Load a library (character, nature, fx, clouds) or a game script with that name.' },
  // events
  { group: 'events', signature: 'welu.onStart(fn)', description: 'Run fn once when the game starts.' },
  { group: 'events', signature: 'welu.onTick(fn(dt))', description: 'Run fn every frame with the delta time (seconds).' },
  { group: 'events', signature: 'welu.onTimer(seconds, fn)', description: 'Run fn every N seconds (use welu.wait for one-off delays).' },
  { group: 'events', signature: 'welu.onClick(fn)', description: 'Part scripts: run fn when THIS part is clicked.' },
  { group: 'events', signature: 'welu.onTouch(fn(other, isPlayer))', description: 'Part scripts: run fn when a player or part touches this part.' },
  { group: 'events', signature: 'welu.onDestroy(fn)', description: 'Part scripts: run fn just before this part is destroyed.' },
  { group: 'events', signature: 'welu.onKey(key, fn)', description: 'Game scripts: run fn when a key is pressed (e.g. "e", "space").' },
  { group: 'events', signature: 'welu.onChat(fn(username, message))', description: 'Game scripts: run fn on every chat message.' },
  { group: 'events', signature: 'welu.onPlayerJoin(fn(username))', description: 'Game scripts: run fn when a player joins.' },
  { group: 'events', signature: 'welu.onPlayerLeave(fn(username))', description: 'Game scripts: run fn when a player leaves.' },
  { group: 'events', signature: 'welu.onPlayerDied(fn(username))', description: 'Game scripts: run fn when a player dies.' },
  { group: 'events', signature: 'welu.onPlayerDamaged(fn(username, amount, health))', description: 'Game scripts: run fn when a player takes damage.' },
  { group: 'events', signature: 'welu.onItemUsed(fn(itemName))', description: 'Run fn when a player uses an inventory item.' },
  { group: 'events', signature: 'welu.onItemEquipped(fn(itemName))', description: 'Run fn when an item is selected in the hotbar.' },
  { group: 'events', signature: 'welu.onItemUnequipped(fn(itemName))', description: 'Run fn when an item is deselected.' },
  { group: 'events', signature: 'welu.onGrabbed(fn(itemName))', description: 'Run fn when a part/group is grabbed into the inventory.' },
  { group: 'events', signature: 'welu.onDropped(fn(itemName))', description: 'Run fn when an item is placed back into the world.' },

  // parts
  { group: 'parts', signature: 'welu.this()', description: 'The part this script runs on (nil for game scripts).' },
  { group: 'parts', signature: 'welu.find(name)', description: 'The first part with that name, or nil.' },
  { group: 'parts', signature: 'welu.findAll(name)', description: 'Every part with that name, as a Lua table.' },
  { group: 'parts', signature: 'welu.allParts()', description: 'Every part in the world, as a Lua table.' },
  { group: 'parts', signature: 'welu.create({name=, type=, position=, size=, color=, ...})', description: 'Create a part. type: Block/Sphere/Wedge/Cylinder. Returns the new part.' },
  { group: 'parts', signature: 'part.name / .position / .size / .rotation', description: 'Read or WRITE the part\'s name, {x,y,z} position, size or {x,y,z} rotation in degrees.' },
  { group: 'parts', signature: 'part.color / .material / .transparency', description: 'Color ("#ff0000"), material ("Neon", "Wood", ...) or transparency (0-1).' },
  { group: 'parts', signature: 'part.anchored / .canCollide / .visible', description: 'Physics + visibility flags (true/false).' },
  { group: 'parts', signature: 'part:destroy()', description: 'Delete the part.' },
  { group: 'parts', signature: 'part:clone(offset)', description: 'Copy the part to an offset {x,y,z}; returns the copy.' },
  { group: 'parts', signature: 'part:applyForce(v) / part:applyImpulse(v)', description: 'Push the part with a continuous force / an instant impulse {x,y,z}.' },
  { group: 'parts', signature: 'part:catchFire() / part:extinguish()', description: 'Fire effect on/off.' },
  { group: 'parts', signature: 'part:light(color, brightness, range)', description: 'Attach a light effect (color, 0-10, 0-60).' },
  { group: 'parts', signature: 'part:disableLight() / part:smoke(color) / part:clearSmoke()', description: 'Remove light / add smoke / remove smoke.' },
  { group: 'parts', signature: 'part:weld(other)', description: 'Weld this part to another part.' },
  { group: 'parts', signature: 'part:breakJoints()', description: 'Remove all joints on this part.' },

  // player
  { group: 'player', signature: 'welu.player.name', description: 'The local player\'s username.' },
  { group: 'player', signature: 'welu.player.position', description: 'The player\'s {x,y,z} position (feet).' },
  { group: 'player', signature: 'welu.player.health / .maxHealth', description: 'Read or write the player\'s health.' },
  { group: 'player', signature: 'welu.player.speed', description: 'Read or write the walk speed (default 10.8).' },
  { group: 'player', signature: 'welu.player:teleport(v)', description: 'Teleport the player to {x,y,z}.' },
  { group: 'player', signature: 'welu.player:damage(n) / :heal(n) / :kill() / :respawn()', description: 'Change the player\'s health or respawn them.' },
  { group: 'player', signature: 'welu.player:giveItem(name) / :removeItem(name)', description: 'Add / remove an inventory item by name.' },

  // world
  { group: 'world', signature: 'welu.explode(v, radius, pressure)', description: 'Explosion at {x,y,z} (defaults: radius 4, pressure 500000).' },
  { group: 'world', signature: 'welu.gravity', description: 'Read or write world gravity (default -35).' },
  { group: 'world', signature: 'welu.timeOfDay', description: 'Read or write the clock (0-24 hours; 12 = noon).' },
  { group: 'world', signature: 'welu.weather', description: 'Read or write the weather: "clear", "rain", "snow".' },
  { group: 'world', signature: 'welu.camera.setPosition(v) / .setYaw(deg) / .setPitch(deg) / .release()', description: 'Cutscene camera: jump the camera to a position / yaw / pitch. welu.camera.release() gives control back to the player.' },
  { group: 'world', signature: 'welu.sound(name, volume)', description: 'Play a sound: click, pop, boom, whoosh, chime, alert.' },
  { group: 'world', signature: 'welu.message(text, duration, color)', description: 'Show a message on every player\'s screen.' },
  { group: 'world', signature: 'welu.getVar(name) / welu.setVar(name, value)', description: 'Global variables shared with block rules.' },

  // items
  { group: 'items', signature: 'welu.giveItem(name) / welu.removeItem(name)', description: 'Give the player an item from the project inventory.' },
  { group: 'items', signature: 'welu.dropItem(name)', description: 'Spawn an inventory item into the world in front of the player.' },
  { group: 'items', signature: 'welu.inventoryNames()', description: 'The names of everything in the player\'s inventory.' },

  // util
  { group: 'util', signature: 'welu.wait(seconds)', description: 'Pause this script (other scripts keep running). THE way to make delays.' },
  { group: 'util', signature: 'welu.time()', description: 'Seconds since the game started.' },
  { group: 'util', signature: 'welu.print(...)', description: 'Print to the studio Output panel (also: print(...)).' },
  { group: 'util', signature: 'welu.spawn(fn)', description: 'Run fn in its own thread right away (does not block this script).' },
  { group: 'util', signature: 'welu.after(seconds, fn)', description: 'Run fn ONCE after the delay.' },
  { group: 'util', signature: 'welu.every(seconds, fn)', description: 'Run fn every N seconds (same as welu.onTimer).' },
  { group: 'util', signature: 'welu.distance(a, b)', description: 'Distance between two {x,y,z} points or parts.' },
  { group: 'util', signature: 'welu.magnitude(v)', description: 'Length of a {x,y,z} vector.' },
  { group: 'util', signature: 'welu.lerp(a, b, t)', description: 'Blend two {x,y,z} vectors (t between 0 and 1).' },
  { group: 'parts', signature: 'welu.moveTowards(part, target, step)', description: 'Move a part up to step studs toward target {x,y,z}. Returns the new position.' },
  { group: 'world', signature: 'welu.hud.setText(name, text)', description: 'Change the text of a screen UI element (Button/Sign/Text) by name.' },
  { group: 'world', signature: 'welu.hud.show(name, visible) / .setColor(name, hex)', description: 'Show or hide a screen UI element, or recolor it.' },
];

/** A ready-to-paste example shown in the editor's WeLua tab. */
export const WELU_EXAMPLES: Array<{ title: string; code: string }> = [
  {
    title: 'Trees, rocks and a guard',
    code: [
      '-- A game script: decoration built with WeLua 2',
      'local nature, character = use("nature"), use("character")',
      'for i = 0, 7 do',
      '  local a = i / 8 * math.pi * 2',
      '  nature.tree(nil, math.cos(a) * 20, math.sin(a) * 20, i % 4, 1)',
      '  nature.rock(nil, math.cos(a + 0.3) * 14, 0.5, math.sin(a + 0.3) * 14, 0.8)',
      'end',
      'local guard = character.new(nil)',
      'guard.g:pos(6, 0.5, 0)',
      'wb.onUpdate(function(dt, t) guard.head:rot(0, math.sin(t), 0) end)',
    ].join('\n'),
  },
  {
    title: 'Disappearing bridge',
    code: [
      '-- Place this on a part to make it vanish for 1 second when you touch it, after which it comes back 5 seconds later!',
      'welu.onTouch(function(other, isPlayer)',
      '  if not isPlayer then return end',
      '  local me = welu.this()',
      '  welu.sound("pop", 0.4)',
      '  me.visible = false',
      '  me.canCollide = false',
      '  welu.wait(5)',
      '  me.visible = true',
      '  me.canCollide = true',
      'end)',
    ].join('\n'),
  },
  {
    title: 'Gold pickup',
    code: [
      '-- Put this on a golden part to make picking it up give a point!',
      'welu.onTouch(function(other, isPlayer)',
      '  if not isPlayer then return end',
      '  local score = (welu.getVar("score") or 0) + 1',
      '  welu.setVar("score", score)',
      '  welu.message("Gold: " .. score, 2, "#f0ad4e")',
      '  welu.sound("chime", 0.5)',
      '  welu.this():destroy()',
      'end)',
    ].join('\n'),
  },
  {
    title: 'Magic sword',
    code: [
      '-- This is a game script!!!',
      '-- Using the "Sword" item swings the arm and makes any part',
      '-- named "Target" launch up. Unanchor your targets first ',
      "-- (anchored parts can't move). Add when_used rules on the sword's ",
      "-- parts if you want it to deal damage too.",
      'welu.onItemUsed(function(itemName)',
      '  if itemName ~= "Sword" then return end',
      '  local hits = welu.findAll("Target")',
      '  for _, t in ipairs(hits) do',
      '    if t and t.visible ~= false then',
      '      t:applyImpulse({x = 0, y = 30, z = 0})',
      '    end',
      '  end',
      'end)',
    ].join('\n'),
  },
  {
    title: 'Day/night + weather controller',
    code: [
      '-- This is a game script!!!',
      '-- Makes the sky have a day/night cycle. ',
      '-- You can do the same thing in game Proprieties (deselect all parts)',
      'welu.onStart(function()',
      '  welu.timeOfDay = 8',
      '  while true do',
      '    welu.wait(30)',
      '    local t = welu.timeOfDay + 0.5',
      '    if t >= 24 then t = 0 end',
      '    welu.timeOfDay = t',
      '    if t > 17 and t < 19 then welu.weather = "rain" end',
      '    if t > 6 and t < 8 then welu.weather = "clear" end',
      '  end',
      'end)',
    ].join('\n'),
  },
  {
    title: 'Tower of blocks',
    code: [
      '-- This is a game script.. but works on parts too?',
      '-- This script makes a colorful tower at spawn.',
      'welu.onStart(function()',
      '  local colors = {"#ff4444", "#ffcc00", "#44dd44", "#4a90d9", "#aa66ff"}',
      '  for i = 1, 10 do',
      '    welu.create({',
      '      name = "TowerBlock" .. i,',
      '      type = "Block",',
      '      position = {x = 10, y = 0.5 + (i - 1) * 1, z = 0},',
      '      size = {x = 2, y = 1, z = 2},',
      '      color = colors[(i % #colors) + 1],',
      '      anchored = (i % 2 == 1),',
      '    })',
      '    welu.wait(0.1)',
      '  end',
      '  welu.message("Tower complete!", 3, "#7dff9b")',
      'end)',
    ].join('\n'),
  },
  {
    title: 'Zombie waves',
    code: [
      '-- This is a game script!',
      '-- Spawns some "zombies" (green cubes) every 20 seconds.',
      '-- They chase the player and hurt them on contact.',
      '-- The previous wave despawns when the next one spawns.',
      'local zombies = {}',
      'local hits = {}',
      'welu.every(20, function()',
      '  for _, z in ipairs(zombies) do',
      '    if z then z:destroy() end',
      '  end',
      '  zombies = {}',
      '  hits = {}',
      '  welu.message("A zombie wave spawns!", 3, "#ff5555")',
      '  for i = 1, 5 do',
      '    local z = welu.create({',
      '      name = "Zombie", type = "Block",',
      '      position = {x = 40 + i * 2, y = 2, z = 40 + i * 2},',
      '      size = {x = 2, y = 4, z = 2},',
      '      color = "#3f7d3f",',
      '    })',
      '    table.insert(zombies, z)',
      '  end',
      'end)',
      'welu.onTick(function()',
      '  for _, z in ipairs(zombies) do',
      '    if z and z.visible then',
      '      welu.moveTowards(z, welu.player.position, 0.15)',
      '      if welu.distance(z, welu.player.position) < 3 then',
      '        if welu.time() - (hits[z] or 0) > 1 then',
      '          hits[z] = welu.time()',
      '          welu.player:damage(10)',
      '        end',
      '      end',
      '    end',
      '  end',
      'end)',
    ].join('\n'),
  },
  {
    title: 'Camera cutscene',
    code: [
      '-- Game script. Somehow runs. ',
      '-- Hold the camera at an angle for 5s, then resets it back to player.',
      'welu.onStart(function()',
      '  welu.camera.setPosition({x = 0, y = 30, z = 40})',
      '  welu.camera.setPitch(-30)',
      '  welu.wait(5)',
      '  welu.camera.release()',
      'end)',
    ].join('\n'),
  },
  {
    title: 'Countdown clock',
    code: [
      '-- Game script!!',
      '-- Make a sign count seconds passed.',
      '-- For more context: Repeating timers drive a Sign named "Status".',
      '-- welu.after runs once and welu.every repeats. ',
      "-- The sign is created for you if the world doesn't have one yet.",
      'welu.onStart(function()',
      '  local n = 0',
      '  if not welu.find("Status") then',
      '    local s = welu.create({',
      '      name = "Status", type = "Sign",',
      '      position = {x = 0, y = 4, z = 0},',
      '      size = {x = 4, y = 1, z = 0.2},',
      '      color = "#101020",',
      '    })',
      '    if s then s.label = "Tick 0" end',
      '  end',
      '  welu.after(3, function()',
      '    welu.print("3 seconds passed!")',
      '  end)',
      '  welu.every(1, function()',
      '    n = n + 1',
      '    welu.hud.setText("Status", "Tick " .. n)',
      '  end)',
      'end)',
    ].join('\n'),
  },
];

