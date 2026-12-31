// Read every frame by the play viewport. Scripts change them through the sandbox.
export const WB_CAMERA_BRIDGE: {
  active: boolean;
  position: { x: number; y: number; z: number } | null;
  yaw: number | null;
  pitch: number | null;
  nonce: number;
} = { active: false, position: null, yaw: null, pitch: null, nonce: 0 };

export const WB_PLAYER_CONTROL_BRIDGE = { frozen: false, nonce: 0 };
