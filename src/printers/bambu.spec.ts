import { decrypt, encrypt, liveStatus } from './bambu.js';

describe('Bambu live status mapping', () => {
  it('reports the real progress of a running print', () => {
    expect(liveStatus({ gcode_state: 'RUNNING', mc_percent: 3, mc_remaining_time: 412, subtask_name: 'dragon_x8.gcode.3mf' }))
      .toEqual({ state: 'printing', percent: 3, minutesLeft: 412, jobName: 'dragon_x8' });
  });

  it('maps every Bambu state', () => {
    expect(liveStatus({ gcode_state: 'PREPARE', mc_percent: 0 })?.state).toBe('printing');
    expect(liveStatus({ gcode_state: 'PAUSE', mc_percent: 40, mc_remaining_time: 30 })).toMatchObject({ state: 'paused', percent: 40, minutesLeft: 30 });
    expect(liveStatus({ gcode_state: 'FAILED', mc_percent: 62, mc_remaining_time: 99 })).toMatchObject({ state: 'failed', percent: 62, minutesLeft: 0 });
    expect(liveStatus({ gcode_state: 'FINISH', mc_percent: 100, subtask_name: 'clip' })).toEqual({ state: 'harvest', percent: 100, minutesLeft: 0, jobName: 'clip' });
    // an idle printer shows nothing left over from the last job
    expect(liveStatus({ gcode_state: 'IDLE', mc_percent: 100, subtask_name: 'old job', mc_remaining_time: 5 })).toEqual({ state: 'idle', percent: 0, minutesLeft: 0, jobName: '' });
  });

  it('says nothing until the printer has reported a state', () => {
    expect(liveStatus({})).toBeNull();
    expect(liveStatus({ mc_percent: 50 })).toBeNull();
  });

  it('clamps bad numbers', () => {
    expect(liveStatus({ gcode_state: 'RUNNING', mc_percent: 140, mc_remaining_time: -5 })).toMatchObject({ percent: 100, minutesLeft: 0 });
  });
});

describe('token encryption', () => {
  it('round-trips and never stores the token in the clear', () => {
    process.env.TOKEN_ENC_KEY = 'unit-test-key';
    const secret = 'access-token-value';
    const boxed = encrypt(secret);
    expect(boxed).not.toContain(secret);
    expect(decrypt(boxed)).toBe(secret);
    expect(encrypt(secret)).not.toBe(boxed); // fresh IV every time
  });
});
