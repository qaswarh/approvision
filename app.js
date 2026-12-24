// ============================================================================
// 1. CODE SNIPPETS PER TIME SLOT (8051 ASM vs ATmega328P C vs ATmega328P C++)
// ============================================================================
const SLOT_CODE = {
  msec0: {
    file: "HFi612_msec0.asm (Battery Unloaded ADC Sample)",
    asm: `; HFi612_msec0.asm - Sample battery during dead-time
msec0:
    mov   bvr, #0FFh      ; Start counter at 255
    mov   ccopyf, c       ; Save Carry flag
    clr   cd              ; P3.7 = 0 -> discharge ADC capacitor
ad1:
    jnb   bvco, adfini    ; Stop when comparator P3.6 drops low
    dec   bvr             ; Decrement count (5 cycles = 5.425 us)
    cjne  bvr, #55h, ad1  ; Floor at 0x55 (85 decimal)
adfini:
    setb  cd              ; P3.7 = 1 -> recharge capacitor
    mov   A, bvr
    mov   bvulr, A        ; Latch unloaded battery reading
    mov   c, ccopyf
x_ms0:
    jmp   main`,
    c: `// ATmega328P Bare-Metal C (Hardware 10-bit ADC on PC0 / A0)
void run_msec0(void) {
    ADCSRA |= (1 << ADSC);
    while (ADCSRA & (1 << ADSC)) {
        // Wait ~104 us for hardware SAR conversion
    }
    uint16_t raw = ADC; // 0..1023 (0V..5V from divider)
    uint8_t scaled = (uint8_t)((raw * 255UL) / 1023UL);
    bvulr = (scaled < 0x55) ? 0x55 : scaled;
}`,
    cpp: `// ATmega328P Modern C++ (Type-safe ADC peripheral wrapper)
class BatterySensor {
public:
    static constexpr uint8_t kMinFloor = 0x55;

    static uint8_t sampleUnloaded() noexcept {
        ADCSRA |= _BV(ADSC);
        loop_until_bit_is_clear(ADCSRA, ADSC);
        const uint8_t val = static_cast<uint8_t>((ADC * 255UL) / 1023UL);
        return (val < kMinFloor) ? kMinFloor : val;
    }
};`
  },
  msec1: {
    file: "HFi612_msec1.asm (Timers, Thresholds & 50Hz H-Bridge Start)",
    asm: `; HFi612_msec1.asm - 10ms tick strobes & 50Hz half-cycle start
qsec_p:
    clr   qsecf
    djnz  qsectr, xqsect  ; Decrement 26 -> 0 (250ms)
    setb  qsecf           ; 10ms wide quarter-second strobe
    mov   qsectr, #01Ah
baton:
    jb    noacbf, xbaton  ; Abort if >19.2V critical lockout
    jnb   batonf, xbaton  ; Skip if not in battery mode
    jb    oloadf, xbaton  ; Skip if overloaded
    jnb   invctl, xbaton
    setb  fanf            ; Request cooling fan ON
    clr   invhsd          ; P3.5 = 0 -> Enable SG3525 HF step-up
qout:
    cpl   qpolf           ; Flip 50Hz half-cycle polarity
    jnb   qpolf, qout1
    clr   q0              ; P3.1 = 0 -> Sink optocoupler Q0 ON
    sjmp  xqout
qout1:
    clr   q1              ; P3.0 = 0 -> Sink optocoupler Q1 ON`,
    c: `// ATmega328P Bare-Metal C (Direct PORT register bit manipulation)
void run_msec1(void) {
    flags.qsecf = 0;
    if (--qsectr == 0) { flags.qsecf = 1; qsectr = 26; }

    if (!flags.noacbf && flags.batonf && !flags.oloadf && flags.invctl) {
        flags.fanf = 1;
        PORTB &= ~(1 << PB5); // INVHSD = 0 (Enable SG3525 PWM)

        flags.qpolf ^= 1;     // Toggle polarity every 10ms (50Hz)
        if (flags.qpolf) {
            PORTB &= ~(1 << PB3); // Q0 = 0 (Active-low optocoupler ON)
        } else {
            PORTB &= ~(1 << PB2); // Q1 = 0 (Active-low optocoupler ON)
        }
    }
}`,
    cpp: `// ATmega328P Modern C++ (Compile-time pin abstraction)
template<uint8_t PinBit>
struct ActiveLowPin {
    static void on()  noexcept { PORTB &= ~_BV(PinBit); }
    static void off() noexcept { PORTB |=  _BV(PinBit); }
};

using GateQ0 = ActiveLowPin<PB3>;
using GateQ1 = ActiveLowPin<PB2>;

void Scheduler::execSlot1() noexcept {
    if (!state_.noacbf && state_.batonf && !state_.oloadf && state_.invctl) {
        state_.fanf = true;
        PORTB &= ~_BV(PB5); // Enable HF inverter
        state_.qpolf = !state_.qpolf;
        state_.qpolf ? GateQ0::on() : GateQ1::on();
    }
}`
  },
  msec2: {
    file: "HFi612_msec2.asm (Over-Voltage Lockout, Charging & Fan)",
    asm: `; HFi612_msec2.asm - Battery protection & hysteresis charging
bvhisd:
    jnb   bavhif, xbvhsd  ; >19.2V critical fault?
    setb  noacbf          ; Latch permanent lockout until MCU reset
    setb  chghsd          ; Shut down charger
    clr   acrly           ; Drop AC relay
    setb  invhsd          ; Shut down inverter
    clr   fan
    sjmp  x_ms2
bat_charging:
    jnb   aconf, xbatch
    jnb   baflof, ckbnf   ; If battery < 13.1V (baflof=1):
    jnb   secf, xbatch    ; Wait 30 seconds (chdlyr=31)
    djnz  chdlyr, xbatch
    setb  chingf          ; Start bulk charging`,
    c: `// ATmega328P Bare-Metal C
void run_msec2(void) {
    if (flags.bavhif) { // > 19.2V hardware protection
        flags.noacbf = 1;
        PORTB |= (1 << PB4) | (1 << PB5); // CHGHSD=1, INVHSD=1
        PORTB &= ~(1 << PB0);             // ACRLY=0
        PORTD &= ~(1 << PD4);             // FAN=0
        flags.aconf = flags.batonf = flags.chingf = 0;
        return;
    }
    if (flags.aconf && flags.baflof && flags.secf) {
        if (--chdlyr == 0) {
            chdlyr = 31;
            flags.chingf = 1; // Enable charging after 30s < 13.1V
        }
    }
}`,
    cpp: `// ATmega328P Modern C++
void ChargerController::update(SystemState& s) noexcept {
    if (s.bavhif) {
        s.lockoutAll(); // Disables relays, gates & SG3525 SD pins
        return;
    }
    if (s.aconf && s.baflof && s.secf) {
        if (--chargeDelaySec_ == 0) {
            chargeDelaySec_ = kRechargeDelay;
            s.chingf = true;
        }
    }
}`
  },
  msec3: {
    file: "HFi612_msec3.asm (Overload & 2ms Soft-Start Pulse Limiting)",
    asm: `; HFi612_msec3.asm - Truncate half-cycle to 2ms during soft-start
chkovl:
    setb  oloadp          ; Prepare P3.3 input
    jb    oloadp, softst  ; P3.3=1 means normal; P3.3=0 means overload
    setb  sofstf          ; Trigger narrow 2ms soft-start pulses
    djnz  iolsdr, softst  ; Allow 4 consecutive trips before shutdown
    clr   invctl
    setb  invhsd          ; Disable SG3525
    setb  oloadf
softst:
    jnb   sofstf, clrol
    setb  q0              ; Turn Q0 OFF at 2ms (msec1 -> msec3)
    setb  q1              ; Turn Q1 OFF at 2ms
    djnz  olfilr, xoload  ; Keep narrow pulses for 0.5s (50 * 10ms)
    clr   sofstf`,
    c: `// ATmega328P Bare-Metal C
void run_msec3(void) {
    if (!flags.batonf || !flags.invctl) return;

    if (!flags.sofstf && !(PIND & (1 << PD3))) { // OLOADP == 0
        flags.sofstf = 1;
        if (--iolsdr == 0) {
            flags.invctl = 0;
            PORTB |= (1 << PB5); // INVHSD = 1
            flags.oloadf = 1;
            return;
        }
    }
    if (flags.sofstf) {
        PORTB |= (1 << PB2) | (1 << PB3); // Q0=1, Q1=1 (OFF at 2ms)
        if (--olfilr == 0) {
            flags.sofstf = 0;
            olfilr = 51;
        }
    }
}`,
    cpp: `// ATmega328P Modern C++
void InverterGuard::checkOverload(SystemState& s) noexcept {
    if (!s.batonf || !s.invctl) return;

    const bool overloadTripped = bit_is_clear(PIND, PD3);
    if (!s.sofstf && overloadTripped) {
        s.sofstf = true;
        if (--allowedTrips_ == 0) {
            s.tripOverloadShutdown();
            return;
        }
    }
    if (s.sofstf) {
        GateQ0::off();
        GateQ1::off();
        if (--softStartCycles_ == 0) {
            s.sofstf = false;
            softStartCycles_ = kSoftStart500ms;
        }
    }
}`
  },
  msec5: {
    file: "HFi612_msec5.asm (LED & Buzzer Priority Matrix)",
    asm: `; HFi612_msec5.asm - Priority indicators (Faults > AC > Battery)
batv_hi_i:
    jnb   bavhif, xbvhi   ; Highest priority: >19.2V alarm
    jnb   qsecf, xbvhi    ; Toggle all LEDs + buzzer every 250ms
    cpl   ovrled
    cpl   achled
    cpl   bdsled
    cpl   buzzer
    jmp   x_ms5
Over_load_indicator:
    jnb   oloadf, cloldi
    setb  ovrled          ; Solid Overload LED + continuous buzzer
    setb  buzzer
    jmp   x_ms5`,
    c: `// ATmega328P Bare-Metal C
void run_msec5(void) {
    if (flags.bavhif) {
        if (flags.qsecf) {
            PORTD ^= (1 << PD5) | (1 << PD6) | (1 << PD7);
            PORTB ^= (1 << PB1); // Toggle Buzzer
        }
        return;
    }
    if (flags.oloadf) {
        PORTD |= (1 << PD5); // OVRLED = 1
        PORTB |= (1 << PB1); // BUZZER = 1
        return;
    }
}`,
    cpp: `// ATmega328P Modern C++
void StatusPanel::refresh(const SystemState& s) noexcept {
    if (s.bavhif) {
        if (s.qsecf) toggleAllAlarms();
        return;
    }
    if (s.oloadf) {
        setOverloadAlarm(true);
        return;
    }
}`
  },
  msec8: {
    file: "HFi612_msec8.asm & msec9.asm (Dead-Time Wave Shaping)",
    asm: `; HFi612_msec8.asm - End 50Hz half-cycle at 7ms (dead-time)
msec8:
hcyof7:
    setb  q0              ; P3.1 = 1 -> Turn Q0 optocoupler OFF
    setb  q1              ; P3.0 = 1 -> Turn Q1 optocoupler OFF
xhcyo7:
x_ms8:
    jmp   main            ; Leaves 3ms dead-time (msec8,9,0) before next cycle`,
    c: `// ATmega328P Bare-Metal C
void run_msec8(void) {
    // End active 50Hz pulse at 7ms -> creates 3ms dead-time before next 10ms slot
    PORTB |= (1 << PB2) | (1 << PB3);
}`,
    cpp: `// ATmega328P Modern C++
void Scheduler::execSlot8() noexcept {
    GateQ0::off();
    GateQ1::off();
}`
  }
};

// ============================================================================
// 2. COMPLETE UPS612 ACRONYM, FLAG, REGISTER & CONCEPT GLOSSARY
// ============================================================================
const GLOSSARY_DATA = new Array(
  { title: "baflof — Battery Float Flag (25h.0)", desc: "Stands for 'Battery Float Flag'. Set to 1 when unloaded battery voltage drops below 13.1V (bvulr < 197), triggering a 30-second countdown (chdlyr) before bulk charging starts.", asm: "baflof bit 25h.0\ncjne bvulr, #197, ckbflo\nckbflo: jnc cbaflo\nsetb baflof  ; Battery < 13.1V", c: "flags.baflof = (bvulr < 197);", cpp: "constexpr uint8_t BAFLON = 197;\nflg.baflof = (bvulr < BAFLON);" },
  { title: "qpolf — 50 Hz Polarity Flag (21h.1)", desc: "Q-Output Polarity Flag. Flips every 10 ms via 'cpl qpolf' to alternate Q0 (+half cycle) and Q1 (-half cycle) for 50 Hz AC.", asm: "qpolf bit 21h.1\ncpl qpolf\njnb qpolf, qout1\nclr q0", c: "flags.qpolf ^= 1;\nif (flags.qpolf) PORTB &= ~(1 << PB3);", cpp: "flg.qpolf = !flg.qpolf;\nflg.qpolf ? GateQ0::on() : GateQ1::on();" },
  { title: "bvulr & bvr — Battery Voltage Registers (R6, R7)", desc: "bvr counts down during cap discharge in msec0; bvulr latches the unloaded battery reading during dead-time.", asm: "mov A, bvr\nmov bvulr, A", c: "uint8_t bvulr = (uint8_t)((ADC * 255UL) / 1023UL);", cpp: "uint8_t bvulr = BatterySensor::sampleUnloaded();" },
  { title: "bavhif & noacbf — Over-Voltage Lockout (24h.6, 26h.1)", desc: "bavhif triggers >19.2V (bvulr > 250) and latches noacbf=1, permanently shutting down AC relay and inverter until reset.", asm: "jnb bavhif, xbvhsd\nsetb noacbf", c: "if (bvulr > 250) { flags.bavhif = 1; flags.noacbf = 1; }", cpp: "if (bvulr > BAVHIN) state.lockoutAll();" },
  { title: "bafulf & bnfulf — Full (>14.1V) & Near Full (>13.8V)", desc: "bafulf detects >14.1V (208); bnfulf detects >13.8V (205). After 30s at bnfulf, charging stops (chingf=0).", asm: "bafulf bit 24h.7\nbnfulf bit 26h.5", c: "flags.bafulf = (bvulr > 208);\nflags.bnfulf = (bvulr > 205);", cpp: "flg.bafulf = (bvulr > BAFULN);\nflg.bnfulf = (bvulr > BNFULN);" },
  { title: "balowf, baendf & bavlof — Low/End/VeryLow Flags", desc: "balowf (<11.24V) blinks LED; baendf (<10.3V) starts 128s timer; bavlof (<8.0V) forces immediate shutdown.", asm: "balowf bit 25h.1\nbaendf bit 25h.2\nbavlof bit 25h.3", c: "flags.balowf = (bvulr < 173);\nflags.baendf = (bvulr < 162);\nflags.bavlof = (bvulr < 125);", cpp: "flg.balowf = (bvulr < BALOWN);\nflg.baendf = (bvulr < BAENDN);\nflg.bavlof = (bvulr < BAVLON);" },
  { title: "acinpf, acdlyf & acbatf — AC Sense & Changeover Flags", desc: "acinpf = valid AC pulses; acdlyf = ~9.2s return delay; acbatf = mode select (1=AC, 0=Battery).", asm: "acinpf bit 20h.7\nacdlyf bit 20h.5\nacbatf bit 25h.5", c: "if (flags.acdlyf && --acdlyr == 0) { flags.acbatf = 1; flags.acdlyf = 0; }", cpp: "if (flg.acdlyf && --acdlyr == 0) flg.transferToAc();" },
  { title: "aconf, batonf & chingf — Operating Mode Flags", desc: "aconf = AC mode active; batonf = Battery inverter active; chingf = Bulk charging active (chghsd=0).", asm: "aconf bit 22h.1\nbatonf bit 22h.0\nchingf bit 23h.4", c: "if (flags.aconf && flags.chingf) PORTB &= ~(1 << PB4);", cpp: "Hw::setChargerEnabled(flg.aconf && flg.chingf);" },
  { title: "sofstf, oloadf & invctl — Soft-Start & Overload Flags", desc: "sofstf truncates pulses at 2ms (msec3) for 0.5s; oloadf latches overload trip; invctl enables inverter.", asm: "sofstf bit 23h.6\noloadf bit 21h.3\ninvctl bit 21h.0", c: "if (flags.sofstf) PORTB |= (1 << PB2) | (1 << PB3);", cpp: "if (flg.sofstf) Hw::gatesOff();" },
  { title: "chghsd & invhsd — SG3525 Shutdown Pins (P3.4, P3.5)", desc: "Wired to SG3525 Pin-10. Logic 1 = PWM OFF (shutdown); Logic 0 = PWM ON (running).", asm: "clr chghsd ; Charge ON\nsetb invhsd ; Inverter OFF", c: "PORTB &= ~(1 << PB5); // Inverter ON", cpp: "Hw::setInverterEnabled(true);" },
  { title: "qsecf, hsecf & secf — 250ms, 500ms & 1000ms Strobes", desc: "10ms wide timing pulses generated in msec1 from qsectr (26), hsectr (51), and sectr (101).", asm: "qsecf bit 21h.2\nhsecf bit 23h.3\nsecf bit 24h.1", c: "if (--qsectr == 0) { flags.qsecf = 1; qsectr = 26; }", cpp: "if (--qsectr == 0) { flg.qsecf = true; qsectr = 26; }" }
);

// ============================================================================
// 2B. COMPLETE INSTRUCTION & REGISTER REFERENCE (8051 ASM, AVR C, AVR C++)
// ============================================================================
const REFERENCE_DATA = {
  asm: new Array(
    { name: "SETB bit / CLR bit", cat: "Bit Control", desc: "Sets a bit to 1 or clears it to 0 in 1 cycle. Used on Port pins and 20h-2Fh bit flags.", ex: "setb acrly ; AC Relay ON\nclr q0     ; Q0 ON (active low)" },
    { name: "CPL bit", cat: "Bit Control", desc: "Complements (inverts) a bit in place. Used to flip 50 Hz polarity (qpolf) and blink LEDs/buzzer.", ex: "cpl qpolf\ncpl buzzer" },
    { name: "JB / JNB bit, rel", cat: "Conditional Jump", desc: "Jump if Bit is 1 (JB) or 0 (JNB). Guards every routine entry in HFi612_*.asm.", ex: "jb noacbf, xbaton\njnb batonf, xbaton" },
    { name: "DJNZ Rn/direct, rel", cat: "Loop & Timer", desc: "Decrement and Jump if Not Zero. Powers every countdown timer in UPS612.", ex: "djnz acfilr, xacque\nclr acinpf" },
    { name: "CJNE / JC / JNC", cat: "Compare & Branch", desc: "Compares unsigned bytes; sets Carry (C=1) if dest < src (JC = less than, JNC = >=).", ex: "cjne bvulr, #197, ckbflo\nckbflo: jnc cbaflo" },
    { name: "JMP / SJMP", cat: "Unconditional Jump", desc: "Jumps unconditionally to a target label.", ex: "sjmp xacbat\njmp main" },
    { name: "MOV / DEC / XRL", cat: "Data & Logic", desc: "MOV copies data; DEC decrements counters; XRL A, PSW detects 0->1 or 1->0 edge transitions.", ex: "mov bvr, #0FFh\ndec bvr\nxrl a, psw" },
    { name: "ORG / EQU / BIT / RETI", cat: "Directives & ISR", desc: "Sets ISR vectors (ORG 0Bh), constants (EQU), bit flags (BIT), and returns from interrupts (RETI).", ex: "org 0bh\njmp t0isr\nreti" },
    { name: "cl_ram / R0 / @R0 / SP", cat: "Startup & Stack", desc: "R0 indirect loop zeroes all 128 bytes of internal RAM; SP initialized to 0x60.", ex: "mov sp, #060h\nmov r0, #07fh\nclrlop: mov @r0, #00h\ndjnz r0, clrlop" },
    { name: "P0.0 & EA/VPP (Pin 31)", cat: "8051 Hardware Pins", desc: "P0.0 is external data bit 0; EA/VPP (Pin 31) tied HIGH (+5V) selects internal Flash.", ex: "; EA = +5V (Internal Flash)" },
    { name: "qpolf / q0 / q1", cat: "UPS612 50Hz Inverter", desc: "qpolf = Q-Output Polarity Flag; q0 (P3.1) & q1 (P3.0) drive H-bridge optocouplers (0=ON).", ex: "cpl qpolf\nclr q0" },
    { name: "bvr / bvulr / bvldr", cat: "UPS612 ADC Regs", desc: "bvr (R7) = raw count; bvulr (R6) = unloaded voltage at dead-time; bvldr (R5) = loaded voltage.", ex: "mov A, bvr\nmov bvulr, A" },
    { name: "bavhif / bafulf / bnfulf / baflof", cat: "UPS612 High/Charge Flags", desc: "bavhif (>19.2V), bafulf (>14.1V), bnfulf (>13.8V), baflof (<13.1V recharge trigger).", ex: "jnb baflof, ckbnf" },
    { name: "balowf / baendf / bavlof", cat: "UPS612 Low-Bat Flags", desc: "balowf (<11.24V warning), baendf (<10.3V 128s timer), bavlof (<8.0V instant cutoff).", ex: "jnb bavlof, xbvlsd" },
    { name: "acinpf / acdlyf / aconf / batonf", cat: "UPS612 Mode Flags", desc: "acinpf = AC valid; acdlyf = 9.2s return delay; aconf = AC mode; batonf = Battery mode.", ex: "jnb aconf, xbatch" },
    { name: "chghsd / invhsd / sofstf / oloadf", cat: "UPS612 Protection", desc: "chghsd/invhsd = SG3525 SD pins (1=OFF); sofstf = 2ms soft-start; oloadf = overload latch.", ex: "setb invhsd\nsetb oloadf" },
    { name: "noacbf / hcyolf / acbazf / bvhbzf", cat: "UPS612 Lockout & Alerts", desc: "noacbf = >19.2V lockout; hcyolf = half-cycle overload; acbazf/bvhbzf = buzzer flags.", ex: "jb noacbf, xbaton" }
  ),
  c: new Array(
    { name: "DDRB / DDRD / DDRC", cat: "GPIO Direction", desc: "1 = Output (5V), 0 = Input. PC0 (A0) stays 0 for analog battery voltage input.", ex: "DDRB |= 0x3F;\nDDRD &= ~(1 << PD2);\nDDRC &= ~(1 << PC0);" },
    { name: "PORTB / PORTD", cat: "GPIO Output & Pull-Up", desc: "Sets output pins HIGH (1) or LOW (0), or enables pull-ups on inputs.", ex: "PORTB |= (1 << PB0);\nPORTD |= (1 << PD2);" },
    { name: "PINB / PIND", cat: "GPIO Input & Toggle", desc: "Reads external input pin levels; writing 1 to PINx toggles PORTx.", ex: "if (!(PIND & (1 << PD3))) { /* Overload */ }" },
    { name: "TCCR1A / TCCR1B / OCR1A", cat: "Timer1 CTC Mode", desc: "Prescaler 64 + OCR1A=249 at 16 MHz yields exact 1.000 ms interrupts.", ex: "TCCR1B |= (1 << WGM12) | (1 << CS11) | (1 << CS10);\nOCR1A = 249;" },
    { name: "TIMSK1 / ISR / cli() / sei() / SREG", cat: "Interrupts", desc: "OCIE1A enables Timer1 Compare A ISR; cli()/sei() clear/set SREG global interrupt bit.", ex: "cli();\nTIMSK1 |= (1 << OCIE1A);\nsei();" },
    { name: "ADMUX / ADCSRA / ADSC / ADC", cat: "10-Bit SAR ADC", desc: "ADMUX selects AVcc + A0; ADSC starts conversion; ADC holds 0..1023 result.", ex: "ADMUX = (1 << REFS0);\nADCSRA = (1 << ADEN) | (1 << ADSC);\nwhile (ADCSRA & (1 << ADSC));\nuint16_t raw = ADC;" },
    { name: "volatile & 255UL", cat: "C Qualifiers & Types", desc: "volatile prevents ISR flag caching; UL prevents 16-bit integer overflow in ADC scaling.", ex: "volatile uint8_t t0f = 0;\nuint8_t v = (uint8_t)((raw * 255UL) / 1023UL);" }
  ),
  cpp: new Array(
    { name: "constexpr", cat: "Compile-Time Constants", desc: "Evaluates constants at compile time in Flash, using 0 bytes of SRAM.", ex: "constexpr uint8_t BAFLON = 197;" },
    { name: "namespace Hw", cat: "Zero-Cost Scoping", desc: "Organizes hardware register helpers without RAM or Flash overhead.", ex: "namespace Hw { inline void gatesOff() noexcept; }" },
    { name: "inline ... noexcept", cat: "Zero-Overhead Calls", desc: "Compiles pin helpers directly into single-cycle SBI/CBI instructions.", ex: "inline void q0On() noexcept { PORTB &= ~_BV(PB3); }" },
    { name: "PINB = _BV(PB1)", cat: "Atomic Toggle", desc: "Single-cycle AVR hardware output toggle (equivalent to 8051 'cpl').", ex: "PINB = _BV(PB1);" },
    { name: "struct SystemFlags & enum class", cat: "Type-Safe State", desc: "Named boolean fields with default initializers and 1-byte scoped enums.", ex: "enum class UpsMode : uint8_t { Boot, AcMains, Battery };" },
    { name: "template<uint8_t Bit> & static_cast", cat: "Compile-Time Drivers", desc: "Zero-RAM parameterized pin classes and explicit narrowing casts.", ex: "return static_cast<uint8_t>(scaled);" },
    { name: "loop_until_bit_is_clear & No Heap", cat: "AVR-Libc & Safety", desc: "Hardware bit-poll macro and static-only memory (no new/delete/std::cout on 2KB SRAM).", ex: "loop_until_bit_is_clear(ADCSRA, ADSC);" }
  )
};

const UPS612_ACRONYMS = new Array(
  { name: "chdlyr / chdlyn — Charge Delay (15h)", cat: "Charging Timers", desc: "Waits 30s after battery drops <13.1V (baflof) before starting bulk charging.", ex: "ASM: djnz chdlyr, xbatch | C/C++: chdlyr = 31;" },
  { name: "bnfdlr / bnfdln — Near-Full Delay (1Dh)", cat: "Charging Timers", desc: "Holds absorption charging 30s after reaching >13.8V (bnfulf) before stopping.", ex: "ASM: djnz bnfdlr, xbatch | C/C++: bnfdlr = 31;" },
  { name: "chingf / bfulif / bfulir — Charge Status", cat: "Charging Control", desc: "chingf = bulk charging active; bfulif = full LED solid; bfulir = 90s timer.", ex: "ASM: setb chingf | C++: flg.chingf = true;" },
  { name: "bendlr / blowtr / benddf — End Cutoff", cat: "Discharge Cutoff", desc: "128s countdown (blowtr via hsecf) below 10.3V (baendf) before shutdown.", ex: "ASM: djnz blowtr, xbend | C++: bool benddf = false;" },
  { name: "fandlr / fandln / fanf — Cooling Fan", cat: "Thermal / Fan", desc: "Runs fan during load/charge and keeps it on 35s (fandlr) after stopping.", ex: "ASM: mov fandlr, #fandln | C++: fandlr = 35;" },
  { name: "qsectr / hsectr / sectr / flashr", cat: "System Timers", desc: "250ms, 500ms, 1000ms prescalers and boot flash counter (flashn=7).", ex: "ASM: mov qsectr, #26 | C++: uint8_t sectr = 101;" }
);

REFERENCE_DATA.asm.push(...UPS612_ACRONYMS);
REFERENCE_DATA.c.push(...UPS612_ACRONYMS);
REFERENCE_DATA.cpp.push(...UPS612_ACRONYMS);
// ============================================================================
// 3. SIMULATOR ENGINE STATE, HISTORY STACK & 1ms SCHEDULER
// ============================================================================
const sim = {
  running: true,
  slot: 0,
  tickMs: 0,
  lang: "asm",
  vBat: 12.6,
  bvulr: 176,
  acPresent: true,
  overload: false,
  fastMode: false,
  bootTicks: 0,
  inickf: false,
  acinpf: true, acin2f: true, acdlyf: false, acbatf: true,
  aconf: true, batonf: false, chingf: false, fanf: false,
  invctl: false, qpolf: false, sofstf: false, oloadf: false,
  bavhif: false, bafulf: false, bnfulf: false, baflof: false,
  balowf: false, baendf: false, bavlof: false, noacbf: false,
  qsecf: false, hsecf: false, secf: false,
  acfilr: 8, acdlyr: 10, qsectr: 25, hsectr: 50, sectr: 100,
  chdlyr: 10, bnfdlr: 10, olfilr: 15, iolsdr: 4, fandlr: 10,
  acrly: true, achled: true, bdsled: false, ovrled: false,
  buzzer: false, fan: false, chghsd: true, invhsd: true,
  q0: true, q1: true,
  q0Hist: new Array(40).fill(0),
  q1Hist: new Array(40).fill(0)
};

const historyStack = new Array();

function pushHistory() {
  historyStack.push(JSON.parse(JSON.stringify(sim)));
  if (historyStack.length > 200) historyStack.shift();
}

function stepBackward1ms() {
  sim.running = false;
  const playBtn = document.getElementById("btn-play");
  if (playBtn) playBtn.textContent = "Resume";

  if (historyStack.length === 0) {
    renderSim();
    return;
  }

  const prev = historyStack.pop();
  Object.assign(sim, prev);
  sim.running = false;

  const slider = document.getElementById("bat-slider");
  const acChk = document.getElementById("toggle-ac");
  const olChk = document.getElementById("toggle-ol");
  if (slider) slider.value = sim.vBat;
  if (acChk) acChk.checked = sim.acPresent;
  if (olChk) olChk.checked = sim.overload;
  updateBatteryReadoutOnly();
  renderSim();
}

function evaluateBatteryFlagsNow() {
  sim.bavhif = sim.bvulr > 250;
  sim.bafulf = sim.bvulr > 208;
  sim.bnfulf = sim.bvulr > 205;
  sim.baflof = sim.bvulr < 197;
  sim.balowf = sim.bvulr < 173;
  sim.baendf = sim.bvulr < 162;
  sim.bavlof = sim.bvulr < 125;
}

function updateBatteryReadoutOnly() {
  const scaled = Math.round(sim.vBat * 11.16 + 35.7);
  sim.bvulr = Math.max(85, Math.min(255, scaled));
  const avrAdc = Math.min(1023, Math.round((sim.vBat / 25.0) * 1023));
  const vEl = document.getElementById("bat-volts-display");
  const aEl = document.getElementById("bat-adc-display");
  if (vEl) vEl.textContent = sim.vBat.toFixed(2) + " V";
  if (aEl) aEl.textContent = "bvulr: " + sim.bvulr + " | AVR ADC: " + avrAdc;
}

function updateBatteryFromSlider() {
  const slider = document.getElementById("bat-slider");
  if (slider) sim.vBat = parseFloat(slider.value);
  updateBatteryReadoutOnly();
  evaluateBatteryFlagsNow();
  renderSim();
}

function resetSim() {
  historyStack.length = 0;
  sim.vBat = 12.6;
  sim.acPresent = true;
  sim.overload = false;

  const slider = document.getElementById("bat-slider");
  const acChk = document.getElementById("toggle-ac");
  const olChk = document.getElementById("toggle-ol");
  if (slider) slider.value = 12.6;
  if (acChk) acChk.checked = true;
  if (olChk) olChk.checked = false;

  Object.assign(sim, {
    slot: 0, tickMs: 0, bootTicks: 0, inickf: false,
    acinpf: true, acin2f: true, acdlyf: false, acbatf: true,
    aconf: false, batonf: false, chingf: false, fanf: false,
    invctl: false, qpolf: false, sofstf: false, oloadf: false,
    bavhif: false, bafulf: false, bnfulf: false, baflof: false,
    balowf: false, baendf: false, bavlof: false, noacbf: false,
    qsecf: false, hsecf: false, secf: false,
    acfilr: 8, acdlyr: 10, qsectr: 25, hsectr: 50, sectr: 100,
    chdlyr: 10, bnfdlr: 10, olfilr: 15, iolsdr: 4, fandlr: 10,
    acrly: false, achled: false, bdsled: false, ovrled: false,
    buzzer: false, fan: false, chghsd: true, invhsd: true,
    q0: true, q1: true,
    q0Hist: new Array(40).fill(0),
    q1Hist: new Array(40).fill(0)
  });

  updateBatteryFromSlider();
}

function logUartTelemetry() {
  const consoleEl = document.getElementById("uart-console");
  if (!consoleEl) return;
  const mode = sim.bavhif ? "LOCKOUT" : sim.oloadf ? "OVERLOAD" : sim.aconf ? "AC_MAINS" : "BATTERY";
  const line = `[${String(sim.tickMs).padStart(6, "0")} ms] SLOT:msec4 | VBAT:${sim.vBat.toFixed(1)}V (bvulr:${sim.bvulr}) | MODE:${mode} | Q0:${sim.q0 ? 0 : 1} Q1:${sim.q1 ? 0 : 1}\n`;
  consoleEl.textContent += line;
  if (consoleEl.textContent.length > 4000) {
    consoleEl.textContent = consoleEl.textContent.slice(-3000);
  }
  consoleEl.scrollTop = consoleEl.scrollHeight;
}

function step1ms() {
  pushHistory();
  sim.tickMs++;

  if (!sim.inickf) {
    sim.bootTicks++;
    sim.achled = sim.bdsled = sim.ovrled = sim.buzzer = (sim.bootTicks % 4 < 2);
    if (sim.bootTicks >= 10) {
      sim.achled = sim.bdsled = sim.ovrled = sim.buzzer = false;
      if (sim.bvulr <= 250 && sim.bvulr >= 125) {
        sim.inickf = true;
        if (sim.acPresent) {
          sim.aconf = true; sim.acbatf = true; sim.acrly = true; sim.achled = true;
        } else {
          sim.batonf = true; sim.invctl = true; sim.sofstf = true; sim.olfilr = 6; sim.bdsled = true;
        }
      }
    }
    recordWaveforms();
    renderSim();
    return;
  }

  if (sim.acPresent) {
    sim.acinpf = true;
    sim.acfilr = 4;
  } else if (sim.acinpf && --sim.acfilr <= 0) {
    sim.acinpf = false;
  }

  if (sim.acinpf !== sim.acin2f) {
    sim.acin2f = sim.acinpf;
    if (!sim.acin2f) {
      sim.acbatf = false; sim.acdlyf = false;
      sim.aconf = false; sim.acrly = false; sim.chghsd = true; sim.chingf = false;
      sim.batonf = true; sim.invctl = true; sim.sofstf = true; sim.olfilr = 6;
      sim.bdsled = true; sim.achled = false;
    } else {
      sim.acdlyf = true;
      sim.acdlyr = sim.fastMode ? 4 : 15;
    }
  }

  if (sim.acdlyf && --sim.acdlyr <= 0) {
    sim.acdlyf = false;
    sim.acbatf = true;
    sim.batonf = false; sim.invctl = false; sim.invhsd = true; sim.q0 = true; sim.q1 = true;
    sim.aconf = true; sim.bdsled = false; sim.achled = true;
  }

  const stepDec = sim.fastMode ? 10 : 1;

  switch (sim.slot) {
    case 0:
      updateBatteryReadoutOnly();
      evaluateBatteryFlagsNow();
      break;

    case 1:
      sim.qsecf = false;
      if ((sim.qsectr -= stepDec) <= 0) { sim.qsecf = true; sim.qsectr = 25; }
      sim.hsecf = false;
      if ((sim.hsectr -= stepDec) <= 0) { sim.hsecf = true; sim.hsectr = 50; }
      sim.secf = false;
      if ((sim.sectr -= stepDec) <= 0) { sim.secf = true; sim.sectr = 100; }

      evaluateBatteryFlagsNow();

      if (!sim.noacbf && sim.aconf) {
        sim.acrly = true;
        sim.chghsd = !sim.chingf;
        sim.fanf = sim.chingf;
      }

      if (!sim.noacbf && sim.batonf && !sim.oloadf && sim.invctl) {
        sim.fanf = true;
        sim.invhsd = false;
        sim.qpolf = !sim.qpolf;
        if (sim.qpolf) { sim.q0 = false; sim.q1 = true; }
        else { sim.q1 = false; sim.q0 = true; }
      }
      break;

    case 2:
      if (sim.bavhif) {
        sim.noacbf = true; sim.acrly = false; sim.aconf = false; sim.batonf = false;
        sim.chghsd = true; sim.invhsd = true; sim.q0 = true; sim.q1 = true; sim.fan = false;
        break;
      }
      if (sim.batonf && sim.bavlof) {
        sim.invctl = false; sim.invhsd = true; sim.q0 = true; sim.q1 = true; sim.fanf = false;
      }
      if (sim.aconf) {
        if (sim.baflof && sim.secf && --sim.chdlyr <= 0) {
          sim.chdlyr = 8; sim.chingf = true;
        } else if (sim.bnfulf && sim.secf && --sim.bnfdlr <= 0) {
          sim.bnfdlr = 8; sim.chingf = false;
        }
      }
      if (sim.fanf) { sim.fan = true; sim.fandlr = 8; }
      else if (sim.secf && --sim.fandlr <= 0) { sim.fan = false; }
      break;

    case 3:
      if (sim.batonf && sim.invctl) {
        if (!sim.sofstf && sim.overload) {
          sim.sofstf = true;
          if (--sim.iolsdr <= 0) {
            sim.invctl = false; sim.invhsd = true; sim.q0 = true; sim.q1 = true;
            sim.oloadf = true; sim.iolsdr = 4;
          }
        }
        if (sim.sofstf) {
          sim.q0 = true; sim.q1 = true;
          if (--sim.olfilr <= 0) { sim.sofstf = false; sim.olfilr = 15; }
        }
      }
      if (sim.oloadf && !sim.overload && sim.secf) {
        sim.oloadf = false; sim.invctl = true;
      }
      break;

    case 4:
      logUartTelemetry();
      break;

    case 5:
      if (sim.bavhif) {
        if (sim.qsecf) {
          sim.ovrled = !sim.ovrled; sim.achled = !sim.achled;
          sim.bdsled = !sim.bdsled; sim.buzzer = !sim.buzzer;
        }
        break;
      }
      if (sim.acdlyf && sim.qsecf) sim.achled = !sim.achled;
      else if (sim.aconf) {
        if (sim.chingf && sim.hsecf) sim.achled = !sim.achled;
        else if (!sim.chingf) sim.achled = true;
      }
      sim.ovrled = sim.oloadf || (sim.batonf && sim.baendf);
      sim.buzzer = sim.oloadf || (sim.batonf && sim.baendf && sim.hsecf);
      if (sim.batonf) {
        sim.bdsled = sim.balowf ? (sim.qsecf ? !sim.bdsled : sim.bdsled) : true;
      }
      break;

    case 6:
    case 7:
      break;

    case 8:
    case 9:
      sim.q0 = true;
      sim.q1 = true;
      break;
  }

  recordWaveforms();
  renderSim();
  sim.slot = (sim.slot + 1) % 10;
}

function recordWaveforms() {
  sim.q0Hist.push(sim.q0 ? 0 : 1);
  sim.q0Hist.shift();
  sim.q1Hist.push(sim.q1 ? 0 : 1);
  sim.q1Hist.shift();
}

function getHighlightedLines(slot, lang) {
  if (slot === 0) {
    if (lang === "asm") return new Array(2, 5, 6, 7, 10, 11, 12);
    if (lang === "c") return new Array(2, 3, 4, 5, 6);
    if (lang === "cpp") return new Array(4, 5, 6, 7, 8);
  }
  if (slot === 1 && !sim.noacbf && sim.batonf && !sim.oloadf && sim.invctl) {
    if (lang === "asm") return sim.qpolf ? new Array(12, 13, 14) : new Array(12, 13, 16);
    if (lang === "c") return sim.qpolf ? new Array(7, 8) : new Array(7, 9);
    if (lang === "cpp") return new Array(5, 6);
  }
  if (slot === 2 && sim.bavhif) {
    return lang === "cpp" ? new Array(2) : new Array(2, 3, 4, 5, 6, 7);
  }
  if (slot === 3 && sim.sofstf) {
    if (lang === "asm") return new Array(11, 12, 13, 14);
    if (lang === "c") return new Array(11, 12, 13);
    if (lang === "cpp") return new Array(8, 9, 10);
  }
  if (slot === 8 || slot === 9) {
    return lang === "asm" ? new Array(3, 4) : new Array(3);
  }
  return new Array();
}

function renderHighlightedCode(codeText, activeLines) {
  const viewer = document.getElementById("code-viewer");
  if (!viewer) return;
  viewer.innerHTML = "";
  codeText.split("\n").forEach((line, idx) => {
    const span = document.createElement("span");
    span.className = "code-line" + (activeLines.includes(idx) ? " exec-active" : "");
    span.textContent = line || " ";
    viewer.appendChild(span);
  });
}

function renderSim() {
  const slotEl = document.getElementById("slot-display");
  if (slotEl) slotEl.textContent = "msec" + sim.slot;

  const tickEl = document.getElementById("tick-display") || document.getElementById("ms-display");
  if (tickEl) tickEl.textContent = sim.tickMs + " ms";

  const backBtn = document.getElementById("btn-back") || document.getElementById("btn-step-back");
  if (backBtn) backBtn.disabled = (historyStack.length === 0);

  const mode = !sim.inickf ? "BOOT TEST" :
    sim.bavhif ? "OVERVOLT LOCKOUT" :
      sim.oloadf ? "OVERLOAD TRIP" :
        sim.acdlyf ? "AC QUALIFYING" :
          sim.aconf ? (sim.chingf ? "AC + CHARGING" : "AC + FLOAT") :
            "BATTERY INVERTER";
  const modeEl = document.getElementById("mode-display");
  if (modeEl) modeEl.textContent = mode;

  const setPin = (id, active, warn = false) => {
    const el = document.getElementById(id);
    if (el) el.className = "pin-box" + (active ? (warn ? " warn" : " on") : "");
  };
  setPin("pin-acrly", sim.acrly);
  setPin("pin-achled", sim.achled);
  setPin("pin-bdsled", sim.bdsled);
  setPin("pin-ovrled", sim.ovrled, true);
  setPin("pin-buzzer", sim.buzzer, true);
  setPin("pin-fan", sim.fan);
  setPin("pin-chghsd", !sim.chghsd);
  setPin("pin-invhsd", !sim.invhsd);

  const flagNames = new Array(
    new Array("acinpf", sim.acinpf), new Array("acdlyf", sim.acdlyf), new Array("aconf", sim.aconf), new Array("batonf", sim.batonf),
    new Array("chingf", sim.chingf), new Array("invctl", sim.invctl), new Array("qpolf", sim.qpolf), new Array("sofstf", sim.sofstf),
    new Array("oloadf", sim.oloadf), new Array("bavhif", sim.bavhif), new Array("bnfulf", sim.bnfulf), new Array("baflof", sim.baflof),
    new Array("balowf", sim.balowf), new Array("baendf", sim.baendf), new Array("bavlof", sim.bavlof), new Array("noacbf", sim.noacbf)
  );

  const flagsEl = document.getElementById("flags-container");
  if (flagsEl) {
    flagsEl.innerHTML = "";
    flagNames.forEach(([k, v]) => {
      const chip = document.createElement("div");
      chip.className = "flag-chip" + (v ? " active" : "");
      const sp = document.createElement("span");
      sp.textContent = k;
      const st = document.createElement("strong");
      st.textContent = v ? "1" : "0";
      chip.appendChild(sp);
      chip.appendChild(st);
      flagsEl.appendChild(chip);
    });
  }

  const codeKey = SLOT_CODE["msec" + sim.slot] ? ("msec" + sim.slot) : "msec8";
  const titleEl = document.getElementById("code-slot-title");
  if (titleEl) titleEl.textContent = SLOT_CODE[codeKey].file;
  renderHighlightedCode(SLOT_CODE[codeKey][sim.lang], getHighlightedLines(sim.slot, sim.lang));

  drawScope();
}

function drawScope() {
  const canvas = document.getElementById("scope-canvas");
  if (!canvas) return;
  const ctx = canvas.getContext("2d");
  const w = canvas.width, h = canvas.height;
  ctx.clearRect(0, 0, w, h);

  ctx.strokeStyle = "#1e293b";
  ctx.lineWidth = 1;
  for (let x = 0; x < w; x += 26) {
    ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, h); ctx.stroke();
  }

  const drawTrace = (arr, yBase, color, label) => {
    ctx.fillStyle = color;
    ctx.font = "11px monospace";
    ctx.fillText(label, 8, yBase - 26);

    ctx.strokeStyle = color;
    ctx.lineWidth = 2;
    ctx.beginPath();
    const stepX = w / arr.length;
    arr.forEach((val, i) => {
      const x = i * stepX;
      const y = val ? yBase - 22 : yBase;
      if (i === 0) ctx.moveTo(x, y);
      else {
        ctx.lineTo(x, arr[i - 1] ? yBase - 22 : yBase);
        ctx.lineTo(x, y);
      }
    });
    ctx.stroke();
  };

  drawTrace(sim.q0Hist, 55, "#38bdf8", "Q0 Gate (+Half Cycle)");
  drawTrace(sim.q1Hist, 125, "#22c55e", "Q1 Gate (-Half Cycle)");
}
// ============================================================================
// 4. GLOSSARY & REFERENCE RENDERERS
// ============================================================================
function renderGlossary(filter = "") {
  const q = filter.toLowerCase();
  const listEl = document.getElementById("glossary-list");
  if (!listEl) return;
  listEl.innerHTML = "";

  const items = GLOSSARY_DATA.filter(g =>
    g.title.toLowerCase().includes(q) ||
    g.desc.toLowerCase().includes(q) ||
    g.asm.toLowerCase().includes(q) ||
    g.c.toLowerCase().includes(q) ||
    g.cpp.toLowerCase().includes(q)
  );

  items.forEach(g => {
    const card = document.createElement("div");
    card.className = "gloss-item";

    const h3 = document.createElement("h3");
    h3.textContent = g.title;
    card.appendChild(h3);

    const p = document.createElement("p");
    p.textContent = g.desc;
    card.appendChild(p);

    const cols = document.createElement("div");
    cols.className = "gloss-cols";

    new Array(
      new Array("8051 ASSEMBLY", g.asm),
      new Array("ATmega328P C", g.c),
      new Array("ATmega328P C++", g.cpp)
    ).forEach(([label, codeText]) => {
      const box = document.createElement("pre");
      box.className = "gloss-code";
      const lbl = document.createElement("span");
      lbl.textContent = label;
      box.appendChild(lbl);
      box.appendChild(document.createTextNode(codeText));
      cols.appendChild(box);
    });

    card.appendChild(cols);
    listEl.appendChild(card);
  });
}

let activeRefLang = "asm";
function renderReference(filter = "") {
  const listEl = document.getElementById("ref-list");
  if (!listEl) return;
  const q = filter.toLowerCase();
  listEl.innerHTML = "";

  const entries = (REFERENCE_DATA[activeRefLang] || new Array()).filter(item =>
    item.name.toLowerCase().includes(q) ||
    item.cat.toLowerCase().includes(q) ||
    item.desc.toLowerCase().includes(q) ||
    item.ex.toLowerCase().includes(q)
  );

  entries.forEach(item => {
    const card = document.createElement("div");
    card.className = "gloss-item";

    const h3 = document.createElement("h3");
    h3.textContent = item.name + " [" + item.cat + "]";
    card.appendChild(h3);

    const p = document.createElement("p");
    p.textContent = item.desc;
    card.appendChild(p);

    const pre = document.createElement("pre");
    pre.className = "gloss-code";
    pre.textContent = item.ex;
    card.appendChild(pre);

    listEl.appendChild(card);
  });
}

// ============================================================================
// 5. EXPANDED 150-QUESTION QUIZ BANK & TAMPER-PROOF CONTROLLER
// ============================================================================
const BASE_QUIZ = new Array(
  { topic: "asm", ref: "SETB bit / CLR bit", q: "In HFi612_msec1.asm, why are Q0 and Q1 turned ON using 'clr q0' and 'clr q1'?", snippet: "clr q0  ; P3.1 = 0\nclr q1  ; P3.0 = 0", options: new Array("They are active-low outputs sinking current through optocoupler LEDs (0=ON, 1=OFF)", "8051 Port 3 cannot output logic HIGH", "'clr' toggles the pin every 10ms"), answer: 0, explain: "HFi612_ini.asm specifies: '50 Hz inv. Q1 inverted to sink optocoupler's i/p led. 0=on, 1=off.'" },
  { topic: "asm", ref: "qpolf / q0 / q1", q: "How wide is a normal 50Hz inverter output pulse before dead-time clamping?", snippet: "; msec1 turns Q0 or Q1 ON\n; msec8 sets Q0=1, Q1=1", options: new Array("10 ms (100% duty)", "7 ms (msec1 to msec8), leaving 3 ms dead-time", "2 ms (msec1 to msec3)"), answer: 1, explain: "Turning ON in msec1 and OFF in msec8 produces a 7 ms active pulse and 3 ms dead-time per 10 ms half-cycle." },
  { topic: "asm", ref: "DJNZ", q: "What does 'djnz acfilr, xacque' do in HFi612_main.asm?", snippet: "djnz acfilr, xacque\nclr acinpf", options: new Array("Decrements acfilr and jumps to xacque if not zero; clears acinpf when it hits 0", "Doubles acfilr and jumps if zero", "Disables Timer 0 interrupt"), answer: 0, explain: "DJNZ (Decrement and Jump if Not Zero) filters missing AC half-cycles for 7 ms before declaring AC failure." },
  { topic: "asm", ref: "CJNE", q: "In 'cjne bvulr, #208, ckbful', when is the Carry flag (C) set to 1?", snippet: "cjne bvulr, #208, ckbful\nckbful: jc cbaful", options: new Array("When unsigned bvulr < 208", "When bvulr == 208", "When bvulr > 208"), answer: 0, explain: "On 8051, CJNE sets Carry = 1 if the destination operand is strictly less than the source operand." },
  { topic: "asm", ref: "bvr / bvulr", q: "How does HFi612_msec0.asm measure battery voltage without a built-in ADC?", snippet: "clr cd\nad1: jnb bvco, adfini\ndec bvr\ncjne bvr, #55h, ad1", options: new Array("Discharges a capacitor via P3.7 and counts loop cycles until comparator P3.6 trips", "Reads SPI from an external ADC", "Measures PWM duty cycle on P1.0"), answer: 0, explain: "It uses single-slope RC discharge timing with the 8051's internal analog comparator." },
  { topic: "asm", ref: "bavhif", q: "What happens when battery voltage exceeds 19.2V (bvulr > 250 / bavhif=1)?", snippet: "bvhisd: jnb bavhif, xbvhsd\nsetb noacbf", options: new Array("Latches permanent lockout (noacbf=1) shutting down both AC relay and inverter until reset", "Switches to float charging", "Turns on the cooling fan"), answer: 0, explain: "bvhisd sets noacbf=1, blocking both AC and battery operation until a hardware processor reset." },
  { topic: "asm", ref: "ORG / EQU / BIT / RETI", q: "Why does HFi612_int.asm reload TH0 and TL0 with -913?", snippet: "mov th0, #high(-913)\nmov tl0, #low(-913)", options: new Array("913 machine cycles at 11.0592 MHz equals ~1.000 ms timebase", "It sets 913 Hz PWM frequency", "It clears the 128-byte RAM"), answer: 0, explain: "At 11.0592 MHz (12 clocks/cycle = 921.6 kHz), 913 ticks is ~0.991 ms (~1 ms scheduler tick)." },
  { topic: "asm", ref: "qpolf", q: "What does 'cpl qpolf' accomplish every time msec1 runs in battery mode?", snippet: "qout: cpl qpolf\njnb qpolf, qout1", options: new Array("Alternates positive (Q0) and negative (Q1) half-cycles every 10 ms to create 50 Hz AC", "Checks battery polarity", "Resets the overload counter"), answer: 0, explain: "Flipping qpolf every 10 ms yields a 20 ms full period = 50 Hz output." },
  { topic: "asm", ref: "sofstf", q: "What is the role of 'sofstf' in HFi612_msec3.asm?", snippet: "softst: jnb sofstf, clrol\nsetb q0\nsetb q1", options: new Array("Truncates inverter pulses at msec3 (2 ms width) for 0.5s during startup or overload", "Turns off the buzzer", "Delays AC transfer by 9 seconds"), answer: 0, explain: "Soft-start limits inrush current by shutting off Q0/Q1 early at slot msec3 (2 ms pulse) for 50 half-cycles." },
  { topic: "asm", ref: "cl_ram", q: "In HFi612_ini.asm, how much internal RAM does the loop 'clrlop' clear?", snippet: "cl_ram: mov r0, #07fh\nclrlop: mov @r0, #00h\ndjnz r0, clrlop", options: new Array("128 bytes (0x00 to 0x7F)", "256 bytes", "64 KB external RAM"), answer: 0, explain: "R0 counts down from 0x7F (127) to 0x00, zeroing all 128 bytes of internal RAM." },
  { topic: "c", ref: "DDRB", q: "Which C statement configures PB0..PB5 as outputs on an ATmega328P without changing PB6/PB7?", snippet: "// Set PB0..PB5 as outputs", options: new Array("DDRB |= 0x3F;", "PORTB = 0x3F;", "PINB |= 0x3F;"), answer: 0, explain: "0x3F is binary 0011_1111, setting bits 0..5 in Data Direction Register B (DDRB)." },
  { topic: "c", ref: "PORTB / PORTD", q: "How do you enable the internal pull-up resistor on input pin PD2 (ACINP) in bare-metal C?", snippet: "DDRD &= ~(1 << PD2);", options: new Array("PORTD |= (1 << PD2);", "DDRD |= (1 << PD2);", "PIND |= (1 << PD2);"), answer: 0, explain: "When a pin is configured as input (DDRx bit = 0), writing 1 to PORTx enables its internal pull-up resistor." },
  { topic: "c", ref: "volatile", q: "Why must 't0f' be declared 'volatile' in ATmega328P C?", snippet: "volatile uint8_t t0f = 0;\nISR(TIMER1_COMPA_vect) { t0f = 1; }", options: new Array("Prevents compiler optimization from caching t0f in a register inside the main loop", "Stores t0f in EEPROM", "Makes t0f read-only"), answer: 0, explain: "Without 'volatile', gcc -O2 may read t0f once and loop forever in while(!t0f)." },
  { topic: "c", ref: "TCCR1A / TCCR1B / OCR1A", q: "What prescaler and OCR1A value produce an exact 1 ms interrupt on a 16 MHz ATmega328P?", snippet: "// Timer1 CTC mode", options: new Array("Prescaler 64, OCR1A = 249", "Prescaler 8, OCR1A = 100", "Prescaler 1024, OCR1A = 1000"), answer: 0, explain: "16,000,000 / 64 = 250,000 Hz. Counting 0..249 (250 ticks) takes exactly 1.000 ms." },
  { topic: "c", ref: "PORTB / PORTD", q: "Which expression clears bit PB4 (CHGHSD = 0) to enable the SG3525 charger in C?", snippet: "// Active-low shutdown pin on PB4", options: new Array("PORTB &= ~(1 << PB4);", "PORTB |= (1 << PB4);", "PORTB ^= (1 << PB4);"), answer: 0, explain: "ANDing with ~(1 << PB4) forces bit 4 to 0 while leaving all other PORTB bits untouched." },
  { topic: "c", ref: "ADSC", q: "What does 'while (ADCSRA & (1 << ADSC));' do during an ATmega328P ADC reading?", snippet: "ADCSRA |= (1 << ADSC);\nwhile (ADCSRA & (1 << ADSC));", options: new Array("Polls the Start Conversion bit until hardware clears it upon completion", "Resets the ADC clock", "Enables ADC auto-trigger"), answer: 0, explain: "ADSC remains 1 during conversion (~104 us at 125 kHz ADC clock) and drops to 0 when ADC holds the result." },
  { topic: "c", ref: "ADMUX / ADCSRA / ADSC / ADC", q: "How many bits of resolution does the ATmega328P hardware ADC provide?", snippet: "uint16_t raw = ADC;", options: new Array("10-bit (0 to 1023)", "8-bit (0 to 255)", "12-bit (0 to 4095)"), answer: 0, explain: "The ATmega328P SAR ADC produces a 10-bit unsigned value (0..1023)." },
  { topic: "c", ref: "TIMSK1 / ISR / cli() / sei() / SREG", q: "What does 'cli()' followed by 'sei()' do during Timer1 setup?", snippet: "cli();\n// configure Timer1 registers\nsei();", options: new Array("Temporarily disables global interrupts for atomic register setup, then re-enables them", "Clears and sets EEPROM", "Starts and stops the watchdog timer"), answer: 0, explain: "Disabling interrupts while writing 16-bit timer registers prevents partial-write race conditions." },
  { topic: "c", ref: "PINB / PIND", q: "Which C operator checks if overload pin PD3 is LOW (tripped)?", snippet: "// PD3 = 0 means overload", options: new Array("if ((PIND & (1 << PD3)) == 0)", "if (PORTD & (1 << PD3))", "if (DDRD == PD3)"), answer: 0, explain: "PIND reflects the external logic level on Port D pins; masking with (1 << PD3) isolates bit 3." },
  { topic: "c", ref: "255UL", q: "In C, why use '255UL' when scaling 'raw * 255UL / 1023UL'?", snippet: "uint8_t scaled = (uint8_t)((raw * 255UL) / 1023UL);", options: new Array("Prevents 16-bit integer overflow (1023 * 255 = 260,865 > 65,535)", "Converts the number to floating point", "Rounds up to the nearest power of 2"), answer: 0, explain: "On 8-bit AVR, 'int' is 16-bit (max 65,535). Using UL forces 32-bit unsigned arithmetic." },
  { topic: "cpp", ref: "constexpr", q: "Why is 'constexpr' preferred over '#define' for UPS612 thresholds in modern C++?", snippet: "constexpr uint8_t BAFULN = 208;", options: new Array("It enforces strict type safety and scoping while still costing 0 bytes of SRAM", "It allocates dynamic heap memory", "It allows modifying the constant during an ISR"), answer: 0, explain: "constexpr provides compile-time evaluation like #define, but respects C++ namespaces and type checking." },
  { topic: "cpp", ref: "PINB = _BV(PB1)", q: "What does 'PINB = _BV(PB1);' do on an ATmega328P?", snippet: "inline void toggleBuzzer() noexcept { PINB = _BV(PB1); }", options: new Array("Toggles PB1 output state in 1 clock cycle via AVR hardware pin-toggle logic", "Reads PB1 into the accumulator", "Shorts PB1 to ground"), answer: 0, explain: "Writing 1 to a bit in PINx atomically flips the corresponding PORTx output bit." },
  { topic: "cpp", ref: "inline ... noexcept", q: "Why mark hardware helper functions 'inline' and 'noexcept' on AVR?", snippet: "inline void q0On() noexcept { PORTB &= ~_BV(PB3); }", options: new Array("Eliminates function call overhead and avoids C++ exception unwinding tables", "Forces the function to run on a second CPU core", "Enables floating-point emulation"), answer: 0, explain: "Inlining compiles down to a single 'cbi PORTB, 3' instruction with zero call/ret overhead." },
  { topic: "cpp", ref: "namespace Hw", q: "How do C++ namespaces improve porting HFi612_*.asm compared to flat C globals?", snippet: "namespace Hw { void gatesOff() noexcept; }", options: new Array("Groups hardware register calls cleanly without consuming any Flash or RAM", "Creates virtual method tables (vtables)", "Compresses code into EEPROM"), answer: 0, explain: "Namespaces are purely compile-time scope rules with zero runtime cost." },
  { topic: "cpp", ref: "struct SystemFlags", q: "What benefit does default member initialization in 'struct SystemFlags' provide?", snippet: "struct SystemFlags { bool bato1f = true; bool aconf = false; };", options: new Array("Guarantees deterministic boot states without needing a manual memset/cl_ram loop", "Stores flags in Flash memory", "Makes all flags atomic across threads"), answer: 0, explain: "C++11 member initializers ensure every flag starts in its exact intended boot state." },
  { topic: "cpp", ref: "Why No Heap", q: "Why should dynamic allocation ('new' / 'std::vector') be avoided in UPS612 C++ firmware?", snippet: "// Static arrays & structs only", options: new Array("ATmega328P has only 2 KB SRAM and heap fragmentation could crash real-time 50Hz control", "avr-gcc does not support structs", "Heap memory runs slower than EEPROM"), answer: 0, explain: "Deterministic safety-critical firmware uses static/compile-time allocation so RAM usage is 100% known at compile time." },
  { topic: "cpp", ref: "template<uint8_t Bit> & static_cast", q: "What does 'static_cast<uint8_t>(scaled)' do in C++?", snippet: "return static_cast<uint8_t>(scaled);", options: new Array("Performs an explicit, compile-time checked numeric conversion", "Performs a runtime RTTI dynamic check", "Reinterprets memory pointers"), answer: 0, explain: "static_cast documents intentional narrowing conversions cleanly for compiler warnings." },
  { topic: "cpp", ref: "template<uint8_t Bit> & static_cast", q: "How can a C++ template parameterize active-low gate pins with zero RAM cost?", snippet: "template<uint8_t Bit> struct Gate { static void off() { PORTB |= _BV(Bit); } };", options: new Array("The bit mask is baked directly into machine instructions at compile time", "It allocates an object on the heap per pin", "It uses function pointers in SRAM"), answer: 0, explain: "Non-type template parameters compile to immediate bit-manipulation instructions (sbi/cbi)." },
  { topic: "cpp", ref: "enum class", q: "Which C++11 feature restricts implicit integer conversions on strongly typed enums?", snippet: "enum class UpsMode : uint8_t { Boot, AcMains, Battery, Fault };", options: new Array("enum class (scoped enumeration)", "typedef enum", "#define ENUM"), answer: 0, explain: "enum class prevents accidental mixing of states with raw integers and lets you specify ': uint8_t' to save RAM." },
  { topic: "cpp", ref: "inline ... noexcept", q: "Why is 'noexcept' good practice on embedded C++ ISR helpers?", snippet: "inline void setAcrly(bool on) noexcept;", options: new Array("Signals the compiler that no exceptions will ever propagate, tightening code generation", "Disables all hardware interrupts", "Turns off compiler optimizations"), answer: 0, explain: "Embedded AVR builds disable exceptions (-fno-exceptions), and noexcept documents that contract clearly." }
);

function buildFullQuizBank() {
  const full = [...BASE_QUIZ];
  const thresholds = new Array(
    { name: "BAVHIN", ref: "bavhif", val: 250, cond: "> 19.2V (Battery Very High lockout)" },
    { name: "BAFULN", ref: "bafulf", val: 208, cond: "> 14.1V (Battery Full threshold)" },
    { name: "BNFULN", ref: "bnfulf", val: 205, cond: "> 13.8V (Battery Near Full absorption)" },
    { name: "BAFLON", ref: "baflof", val: 197, cond: "< 13.1V (Float / Recharge trigger)" },
    { name: "BAMIDN", ref: "bvr / bvulr", val: 183, cond: "~ 12.0V (Nominal mid-point)" },
    { name: "BALOWN", ref: "balowf", val: 173, cond: "< 11.24V (Battery Low LED blink)" },
    { name: "BAENDN", ref: "baendf", val: 162, cond: "< 10.3V (Battery End pre-cutoff)" },
    { name: "BAVLON", ref: "bavlof", val: 125, cond: "< 8.0V (Immediate cutoff)" }
  );
  thresholds.forEach(t => {
    full.push({ topic: "asm", ref: t.ref, q: `In HFi612_ini.asm, constant '${t.name} equ ${t.val}' corresponds to which battery condition?`, snippet: `${t.name.toLowerCase()} equ ${t.val}`, options: new Array(t.cond, "AC Mains 50Hz frequency check", "Cooling fan 35-second run-on timer"), answer: 0, explain: `In HFi612_ini.asm, ${t.name} = ${t.val} represents ${t.cond}.` });
  });

  const pins = new Array(
    { name: "PIN_ACRLY", avr: "PB0 (D8)", p8051: "P1.7", refAsm: "aconf", role: "AC Mains Transfer Relay (1=AC ON)" },
    { name: "PIN_BUZZER", avr: "PB1 (D9)", p8051: "P1.6", refAsm: "CPL", role: "Audible Alarm Buzzer (1=ON)" },
    { name: "PIN_Q1", avr: "PB2 (D10)", p8051: "P3.0", refAsm: "qpolf", role: "50Hz H-Bridge Q1 Optocoupler (0=ON)" },
    { name: "PIN_Q0", avr: "PB3 (D11)", p8051: "P3.1", refAsm: "qpolf", role: "50Hz H-Bridge Q0 Optocoupler (0=ON)" },
    { name: "PIN_CHGHSD", avr: "PB4 (D12)", p8051: "P3.4", refAsm: "chghsd", role: "Charger SG3525 Shutdown (1=OFF, 0=ON)" },
    { name: "PIN_INVHSD", avr: "PB5 (D13)", p8051: "P3.5", refAsm: "invhsd", role: "HF Inverter SG3525 Shutdown (1=OFF, 0=ON)" },
    { name: "PIN_FAN", avr: "PD4 (D4)", p8051: "P1.2", refAsm: "fandlr", role: "Cooling Fan Control (1=ON)" },
    { name: "PIN_OVRLED", avr: "PD5 (D5)", p8051: "P1.3", refAsm: "oloadf", role: "Overload / Caution LED (1=ON)" },
    { name: "PIN_BDSLED", avr: "PD6 (D6)", p8051: "P1.4", refAsm: "balowf", role: "Battery Discharge LED (1=ON)" },
    { name: "PIN_ACHLED", avr: "PD7 (D7)", p8051: "P1.5", refAsm: "chingf", role: "AC Mains & Charging LED (1=ON)" }
  );

  while (full.filter(x => x.topic === "asm").length < 50) {
    const idx = full.filter(x => x.topic === "asm").length;
    const p = pins[idx % pins.length];
    full.push({ topic: "asm", ref: p.refAsm, q: `[ASM #${idx + 1}] In HFi612_ini.asm, which 8051 port pin controls '${p.role}'?`, snippet: `; Function: ${p.role}`, options: new Array(p.p8051, "P0.0 (External Data Bus)", "EA/VPP Pin 31"), answer: 0, explain: `${p.p8051} is assigned to ${p.role} in HFi612_ini.asm.` });
  }
  while (full.filter(x => x.topic === "c").length < 50) {
    const idx = full.filter(x => x.topic === "c").length;
    const p = pins[idx % pins.length];
    const [regBit, arduinoPin] = p.avr.split(" ");
    const portReg = regBit.startsWith("PB") ? "PORTB" : "PORTD";
    full.push({ topic: "c", ref: "PORTB / PORTD", q: `[C #${idx + 1}] Which bare-metal C expression sets ${p.name} (${p.avr} - ${p.role}) HIGH?`, snippet: `// Set ${p.name} HIGH`, options: new Array(`${portReg} |= (1 << ${regBit});`, `${portReg} &= ~(1 << ${regBit});`, `DDRC |= (1 << ${regBit});`), answer: 0, explain: `${p.name} maps to ${p.avr} (${arduinoPin}), so ${portReg} |= (1 << ${regBit}) sets it HIGH.` });
  }
  while (full.filter(x => x.topic === "cpp").length < 50) {
    const idx = full.filter(x => x.topic === "cpp").length;
    const p = pins[idx % pins.length];
    const [regBit] = p.avr.split(" ");
    const pinReg = regBit.startsWith("PB") ? "PINB" : "PIND";
    full.push({ topic: "cpp", ref: "PINB = _BV(PB1)", q: `[C++ #${idx + 1}] Which single-cycle AVR C++ statement atomically toggles ${p.name} (${p.avr})?`, snippet: `// Toggle ${p.name}`, options: new Array(`${pinReg} = _BV(${regBit});`, `delete &${regBit};`, `std::cout << ${regBit};`), answer: 0, explain: `Writing _BV(${regBit}) to ${pinReg} toggles the output latch of ${p.avr} in one clock cycle.` });
  }
  return full;
}

const QUIZ_DATA = buildFullQuizBank();
let quizPool = new Array();
let quizAnswers = new Array();
let qIdx = 0;

function computeQuizScore() {
  let total = 0;
  for (let i = 0; i < quizPool.length; i++) {
    if (quizAnswers[i] !== null && quizAnswers[i] === quizPool[i].answer) total++;
  }
  return total;
}

function jumpToRefFromQuiz(topic, keyword, questionNumber) {
  const targetLang = (topic === "c" || topic === "cpp") ? topic : "asm";
  activeRefLang = targetLang;
  document.querySelectorAll(".tab-btn, .tab-panel").forEach(el => el.classList.remove("active"));
  const singleRefBtn = document.querySelector('.tab-btn[data-tab="reference"]');
  const multiRefBtn = document.querySelector(`.tab-btn[data-tab="ref-${targetLang}"], .tab-btn[data-tab="${targetLang}-ref"]`);
  const activeTabBtn = multiRefBtn || singleRefBtn;
  if (activeTabBtn) {
    activeTabBtn.classList.add("active");
    const panel = document.getElementById("tab-" + activeTabBtn.dataset.tab);
    if (panel) panel.classList.add("active");
  }
  document.querySelectorAll(".ref-lang-btn").forEach(b => b.classList.toggle("active", b.dataset.ref === targetLang));
  document.querySelectorAll('input[placeholder*="8051"], input[placeholder*="C "], input[placeholder*="C++"], #ref-search').forEach(inp => {
    const ph = (inp.placeholder || "").toLowerCase();
    const inpLang = ph.includes("c++") ? "cpp" : ph.includes("8051") ? "asm" : ph.includes("c ") ? "c" : targetLang;
    if (inpLang === targetLang || inp.id === "ref-search") {
      inp.value = keyword;
      inp.dispatchEvent(new Event("input"));
    }
  });
  renderReference(keyword);
  document.querySelectorAll("#ref-quiz-return-bar").forEach(bar => {
    bar.classList.remove("hidden");
    bar.style.display = "flex";
    const lbl = bar.querySelector("#ref-quiz-return-label");
    if (lbl) lbl.textContent = `Opened from Quiz Question #${questionNumber} — Filtered by "${keyword}"`;
  });
}

function startQuiz() {
  const topicEl = document.getElementById("quiz-topic");
  const topic = topicEl ? topicEl.value : "all";
  quizPool = topic === "all" ? [...QUIZ_DATA] : QUIZ_DATA.filter(x => x.topic === topic);
  quizAnswers = new Array(quizPool.length).fill(null);
  qIdx = 0;
  renderQuestion();
}

function renderQuestion() {
  const fb = document.getElementById("quiz-feedback");
  const prevBtn = document.getElementById("btn-prev-q");
  const nextBtn = document.getElementById("btn-next-q");
  const bodyEl = document.getElementById("quiz-body");
  if (!bodyEl) return;

  fb.classList.add("hidden");
  fb.innerHTML = "";
  bodyEl.innerHTML = "";

  const score = computeQuizScore();
  if (prevBtn) prevBtn.classList.toggle("hidden", !(qIdx > 0 && quizPool.length > 0));

  if (qIdx >= quizPool.length) {
    document.getElementById("quiz-progress").textContent = "Quiz Complete!";
    if (nextBtn) nextBtn.classList.add("hidden");
    const done = document.createElement("div");
    done.className = "quiz-q";
    done.textContent = `You scored ${score} out of ${quizPool.length}!`;
    bodyEl.appendChild(done);
    return;
  }

  const item = quizPool[qIdx];
  const savedChoice = quizAnswers[qIdx];
  const isAnswered = (savedChoice !== null);

  document.getElementById("quiz-progress").textContent =
    `Question ${qIdx + 1} of ${quizPool.length} | Topic: ${item.topic.toUpperCase()} | Score: ${score}`;

  const qTitle = document.createElement("div");
  qTitle.className = "quiz-q";
  qTitle.textContent = item.q;
  bodyEl.appendChild(qTitle);

  const snip = document.createElement("pre");
  snip.className = "quiz-snippet";
  snip.textContent = item.snippet;
  bodyEl.appendChild(snip);

  const optsWrap = document.createElement("div");
  optsWrap.className = "quiz-options";

  const showExplanationAndLink = () => {
    fb.innerHTML = "";
    const expText = document.createElement("span");
    expText.textContent = item.explain + " ";
    fb.appendChild(expText);
    if (item.ref) {
      const refLink = document.createElement("button");
      refLink.type = "button";
      refLink.className = "btn-xs";
      refLink.style.marginLeft = "0.4rem";
      refLink.style.borderColor = "var(--accent)";
      refLink.style.color = "var(--accent)";
      refLink.textContent = `Open "${item.ref}" in ${item.topic.toUpperCase()} Ref \u2192`;
      refLink.addEventListener("click", () => jumpToRefFromQuiz(item.topic, item.ref, qIdx + 1));
      fb.appendChild(refLink);
    }
    fb.classList.remove("hidden");
    if (nextBtn) nextBtn.classList.remove("hidden");
  };

  item.options.forEach((optText, i) => {
    const btn = document.createElement("button");
    btn.className = "opt-btn";
    btn.textContent = optText;
    if (isAnswered) {
      btn.disabled = true;
      if (i === item.answer) btn.classList.add("correct");
      else if (i === savedChoice) btn.classList.add("wrong");
    } else {
      btn.addEventListener("click", () => {
        quizAnswers[qIdx] = i;
        optsWrap.querySelectorAll(".opt-btn").forEach((b, bIdx) => {
          b.disabled = true;
          if (bIdx === item.answer) b.classList.add("correct");
          else if (bIdx === i) b.classList.add("wrong");
        });
        document.getElementById("quiz-progress").textContent =
          `Question ${qIdx + 1} of ${quizPool.length} | Topic: ${item.topic.toUpperCase()} | Score: ${computeQuizScore()}`;
        showExplanationAndLink();
      });
    }
    optsWrap.appendChild(btn);
  });

  bodyEl.appendChild(optsWrap);
  if (isAnswered) showExplanationAndLink();
  else if (nextBtn) nextBtn.classList.add("hidden");
}
// ============================================================================
// 6. INTERACTIVE 8051 <-> ATmega328P PINOUT MAPPER
// ============================================================================
const PIN_MAP_DATA = new Array(
  { id: "q0", cat: "inverter", name: "Q0 Gate (50Hz +Half)", p8051: "Pin 11 (P3.1)", pAvr: "Pin 17 (PB3 / D11)", dir: "OUT (Active Low)", note: "0 = Optocoupler LED ON (+half-cycle); 1 = OFF. Clamped off at msec8 for 3ms dead-time.", code: "ASM: clr q0 (ON) / setb q0 (OFF)\nC  : PORTB &= ~(1 << PB3); // ON\nC++: Hw::q0On(); // or GateQ0::on();" },
  { id: "q1", cat: "inverter", name: "Q1 Gate (50Hz -Half)", p8051: "Pin 10 (P3.0)", pAvr: "Pin 16 (PB2 / D10)", dir: "OUT (Active Low)", note: "0 = Optocoupler LED ON (-half-cycle); 1 = OFF. Alternates with Q0 every 10ms via qpolf.", code: "ASM: clr q1 (ON) / setb q1 (OFF)\nC  : PORTB &= ~(1 << PB2); // ON\nC++: Hw::q1On(); // or GateQ1::on();" },
  { id: "invhsd", cat: "inverter", name: "INVHSD (HF Inv SD)", p8051: "Pin 15 (P3.5)", pAvr: "Pin 19 (PB5 / D13)", dir: "OUT (Active High)", note: "Wired to SG3525 Pin-10. 1 = Shutdown HF inverter; 0 = Enable PWM drive.", code: "ASM: clr invhsd (Run) / setb invhsd (Stop)\nC  : PORTB &= ~(1 << PB5); // Enable PWM\nC++: Hw::setInverterEnabled(true);" },
  { id: "oloadp", cat: "inverter", name: "OLOADP (Overload In)", p8051: "Pin 13 (P3.3)", pAvr: "Pin 5 (PD3 / D3)", dir: "IN (Pull-Up)", note: "External current comparator output. 0 = Overload tripped (triggers 2ms soft-start).", code: "ASM: jb oloadp, softst ; 1=OK, 0=Overload\nC  : if (!(PIND & (1 << PD3))) { /* Trip */ }\nC++: if (Hw::isOverloadActive()) { /* Trip */ }" },
  { id: "acinp", cat: "ac", name: "ACINP (AC Mains Sense)", p8051: "Pin 12 (P3.2)", pAvr: "Pin 4 (PD2 / D2)", dir: "IN (Pull-Up)", note: "Optocoupler zero-cross/pulse sense. 0 = AC pulse present; 1 = Missing pulse (>7ms = failure).", code: "ASM: jb acinp, acfil ; 0=AC OK, 1=Missing\nC  : if (!(PIND & (1 << PD2))) { /* Pulse */ }\nC++: if (Hw::isAcPulsePresent()) { /* Pulse */ }" },
  { id: "acrly", cat: "ac", name: "ACRLY (Transfer Relay)", p8051: "Pin 8 (P1.7)", pAvr: "Pin 14 (PB0 / D8)", dir: "OUT (Active High)", note: "Drives mains changeover relay transistor. 1 = Connect utility AC to load; 0 = Inverter.", code: "ASM: setb acrly (AC) / clr acrly (Inv)\nC  : PORTB |= (1 << PB0); // Relay ON\nC++: Hw::setAcrly(true);" },
  { id: "chghsd", cat: "ac", name: "CHGHSD (Charger SD)", p8051: "Pin 14 (P3.4)", pAvr: "Pin 18 (PB4 / D12)", dir: "OUT (Active High)", note: "Charger SG3525 Pin-10 shutdown. 0 = Bulk charging ON; 1 = Charger OFF.", code: "ASM: clr chghsd (Charge) / setb chghsd (Stop)\nC  : PORTB &= ~(1 << PB4); // Charge ON\nC++: Hw::setChargerEnabled(true);" },
  { id: "batadc", cat: "ac", name: "Battery Voltage Sense", p8051: "P1.0/P1.1/P3.6/P3.7", pAvr: "Pin 23 (PC0 / A0)", dir: "ANALOG IN", note: "Replaces 8051 RC-discharge comparator with 10-bit hardware ADC via 47k/10k voltage divider.", code: "ASM: clr cd / jnb bvco, adfini / dec bvr\nC  : ADCSRA |= (1 << ADSC); uint16_t v = ADC;\nC++: uint8_t v = BatterySensor::sampleUnloaded();" },
  { id: "fan", cat: "ui", name: "FAN (Cooling Fan)", p8051: "Pin 3 (P1.2)", pAvr: "Pin 6 (PD4 / D4)", dir: "OUT (Active High)", note: "1 = Fan ON during charging or inverter load; stays on 35s (fandlr) after stopping.", code: "ASM: setb fan (ON) / clr fan (OFF)\nC  : PORTD |= (1 << PD4);\nC++: Hw::setFan(true);" },
  { id: "ovrled", cat: "ui", name: "OVRLED (Overload LED)", p8051: "Pin 4 (P1.3)", pAvr: "Pin 11 (PD5 / D5)", dir: "OUT (Active High)", note: "1 = Solid on overload or battery-end cutoff; blinks on >19.2V lockout.", code: "ASM: setb ovrled / cpl ovrled\nC  : PORTD |= (1 << PD5); // PIND = _BV(PD5) toggle\nC++: Hw::setOvrLed(true); // Hw::toggleOvrLed();" },
  { id: "bdsled", cat: "ui", name: "BDSLED (Battery LED)", p8051: "Pin 5 (P1.4)", pAvr: "Pin 12 (PD6 / D6)", dir: "OUT (Active High)", note: "1 = Solid in normal battery mode; blinks every 250ms when battery < 11.24V (balowf).", code: "ASM: setb bdsled / cpl bdsled\nC  : PORTD |= (1 << PD6); // PIND = _BV(PD6) toggle\nC++: Hw::setBdsLed(true); // Hw::toggleBdsLed();" },
  { id: "achled", cat: "ui", name: "ACHLED (AC/Charge LED)", p8051: "Pin 6 (P1.5)", pAvr: "Pin 13 (PD7 / D7)", dir: "OUT (Active High)", note: "Blinks during bulk charging or AC qualification; solid ON when battery is full.", code: "ASM: setb achled / cpl achled\nC  : PORTD |= (1 << PD7); // PIND = _BV(PD7) toggle\nC++: Hw::setAchLed(true); // Hw::toggleAchLed();" },
  { id: "buzzer", cat: "ui", name: "BUZZER (Alarm)", p8051: "Pin 7 (P1.6)", pAvr: "Pin 15 (PB1 / D9)", dir: "OUT (Active High)", note: "Beeps on mode transfer, blinks on <10.3V pre-cutoff, solid on overload fault.", code: "ASM: setb buzzer / cpl buzzer\nC  : PORTB |= (1 << PB1); // PINB = _BV(PB1) toggle\nC++: Hw::setBuzzer(true); // Hw::toggleBuzzer();" }
);

let selectedSigId = "q0";
let selectedPinCat = "all";

function renderPinout() {
  const sigListEl = document.getElementById("signal-list");
  const chip8051El = document.getElementById("chip-8051");
  const chipAvrEl = document.getElementById("chip-avr");
  const detailEl = document.getElementById("pin-detail-card");
  if (!sigListEl || !chip8051El || !chipAvrEl || !detailEl) return;

  const filtered = selectedPinCat === "all"
    ? PIN_MAP_DATA
    : PIN_MAP_DATA.filter(s => s && s.cat === selectedPinCat);

  if (!filtered.some(s => s && s.id === selectedSigId) && filtered.length > 0) {
    selectedSigId = filtered[0].id;
  }

  const activeObj = PIN_MAP_DATA.find(s => s && s.id === selectedSigId) || PIN_MAP_DATA[0];
  if (!activeObj) return;

  const p8051Str = String(activeObj.p8051 || "");
  const pAvrStr = String(activeObj.pAvr || "");

  sigListEl.innerHTML = "";
  filtered.forEach(sig => {
    const btn = document.createElement("button");
    btn.className = "sig-btn" + (sig.id === selectedSigId ? " active" : "");
    btn.textContent = sig.name;
    btn.addEventListener("click", () => {
      selectedSigId = sig.id;
      renderPinout();
    });
    sigListEl.appendChild(btn);
  });

  const pins8051 = new Array(
    "Pin 1 (P1.0 CVP)", "Pin 40 (VCC +5V)",
    "Pin 2 (P1.1 BVP)", "Pin 39 (P0.0)",
    "Pin 3 (P1.2 FAN)", "Pin 38 (P0.1)",
    "Pin 4 (P1.3 OVRLED)", "Pin 31 (EA/VPP +5V)",
    "Pin 5 (P1.4 BDSLED)", "Pin 20 (GND 0V)",
    "Pin 6 (P1.5 ACHLED)", "Pin 19 (XTAL1 11.059M)",
    "Pin 7 (P1.6 BUZZER)", "Pin 18 (XTAL2)",
    "Pin 8 (P1.7 ACRLY)", "Pin 17 (P3.7 CD)",
    "Pin 9 (RST)", "Pin 16 (P3.6 BVCO)",
    "Pin 10 (P3.0 Q1)", "Pin 15 (P3.5 INVHSD)",
    "Pin 11 (P3.1 Q0)", "Pin 14 (P3.4 CHGHSD)",
    "Pin 12 (P3.2 ACINP)", "Pin 13 (P3.3 OLOADP)"
  );

  chip8051El.innerHTML = "";
  pins8051.forEach(label => {
    const div = document.createElement("div");
    let isSel = false;
    if (p8051Str.startsWith("Pin ")) {
      const pinPrefix = p8051Str.split("(")[0].trim();
      isSel = label.startsWith(pinPrefix + " ");
    } else if (p8051Str) {
      isSel = p8051Str.split("/").some(port => label.includes(port.trim()));
    }
    div.className = "dip-pin mapped" + (isSel ? " selected" : "");
    div.textContent = label;
    chip8051El.appendChild(div);
  });

  const pinsAvr = new Array(
    "Pin 1 (PC6 RESET)", "Pin 28 (PC5 / A5)",
    "Pin 2 (PD0 / RX)", "Pin 27 (PC4 / A4)",
    "Pin 3 (PD1 / TX)", "Pin 26 (PC3 / A3)",
    "Pin 4 (PD2 / ACINP)", "Pin 25 (PC2 / A2)",
    "Pin 5 (PD3 / OLOADP)", "Pin 24 (PC1 / A1)",
    "Pin 6 (PD4 / FAN)", "Pin 23 (PC0 / BAT_ADC)",
    "Pin 7 (VCC +5V)", "Pin 22 (GND 0V)",
    "Pin 8 (GND 0V)", "Pin 21 (AREF)",
    "Pin 9 (XTAL1 16MHz)", "Pin 20 (AVCC +5V)",
    "Pin 10 (XTAL2 16MHz)", "Pin 19 (PB5 / INVHSD)",
    "Pin 11 (PD5 / OVRLED)", "Pin 18 (PB4 / CHGHSD)",
    "Pin 12 (PD6 / BDSLED)", "Pin 17 (PB3 / Q0)",
    "Pin 13 (PD7 / ACHLED)", "Pin 16 (PB2 / Q1)",
    "Pin 14 (PB0 / ACRLY)", "Pin 15 (PB1 / BUZZER)"
  );

  chipAvrEl.innerHTML = "";
  pinsAvr.forEach(label => {
    const div = document.createElement("div");
    const pinNum = pAvrStr.split("(")[0].trim();
    const isSel = pinNum ? label.startsWith(pinNum + " ") : false;
    div.className = "dip-pin mapped" + (isSel ? " selected" : "");
    div.textContent = label;
    chipAvrEl.appendChild(div);
  });

  detailEl.innerHTML = "";
  const title = document.createElement("strong");
  title.textContent = `${activeObj.name} — ${activeObj.dir}`;
  detailEl.appendChild(title);

  const route = document.createElement("div");
  route.style.marginTop = "0.25rem";
  route.style.color = "#fbbf24";
  route.textContent = `8051: ${p8051Str}  --->  ATmega328P: ${pAvrStr}`;
  detailEl.appendChild(route);

  const desc = document.createElement("p");
  desc.style.marginTop = "0.4rem";
  desc.textContent = activeObj.note;
  detailEl.appendChild(desc);

  const pre = document.createElement("pre");
  pre.textContent = activeObj.code;
  detailEl.appendChild(pre);
}

// ============================================================================
// 7. GUIDED TROUBLESHOOTING SCENARIOS (8-SCENARIO FAULT LAB)
// ============================================================================
const SCENARIOS_DATA = new Array(
  {
    id: "sc-softstart",
    title: "Scenario 1: Narrow 2ms Gate Pulses on Battery Startup",
    difficulty: "Beginner",
    symptom: "AC mains just failed. Q0 and Q1 are pulsing for only 2 ms instead of 7 ms, and sofstf = 1. Why?",
    setup: () => {
      resetSim();
      sim.inickf = true; sim.acPresent = false; sim.acinpf = false; sim.acin2f = false;
      sim.aconf = false; sim.acrly = false; sim.batonf = true; sim.invctl = true;
      sim.sofstf = true; sim.olfilr = 20; sim.bdsled = true;
      const ac = document.getElementById("toggle-ac"); const ol = document.getElementById("toggle-ol");
      if (ac) ac.checked = false; if (ol) ol.checked = false;
      updateBatteryFromSlider();
    },
    question: "Which routine truncates Q0/Q1 early at 2 ms, and why?",
    options: new Array(
      "HFi612_msec3.asm sets Q0=1 and Q1=1 while sofstf=1 to limit inrush current on startup",
      "HFi612_msec8.asm is firing 5 ms early",
      "Battery voltage is below 8.0V (bavlof=1)"
    ),
    answer: 0,
    explain: "While sofstf=1, msec3 clamps Q0/Q1 off at 2 ms instead of waiting for msec8 (7 ms) to limit transformer/load inrush."
  },
  {
    id: "sc-overload-lock",
    title: "Scenario 2: Inverter Dead, OVRLED & Buzzer Solid ON",
    difficulty: "Intermediate",
    symptom: "Running on battery at 12.4V, inverter stopped, INVHSD went HIGH, and OVRLED + BUZZER latched solid ON.",
    setup: () => {
      resetSim();
      sim.inickf = true; sim.acPresent = false; sim.acinpf = false; sim.acin2f = false;
      sim.overload = true; sim.batonf = true; sim.invctl = false; sim.invhsd = true;
      sim.oloadf = true; sim.ovrled = true; sim.buzzer = true; sim.bdsled = true;
      const ac = document.getElementById("toggle-ac"); const ol = document.getElementById("toggle-ol");
      const sl = document.getElementById("bat-slider");
      if (ac) ac.checked = false; if (ol) ol.checked = true; if (sl) sl.value = 12.4;
      updateBatteryFromSlider();
    },
    question: "What sequence in HFi612_msec3.asm caused invctl to clear and oloadf to latch?",
    options: new Array(
      "OLOADP (PD3/P3.3) stayed LOW for 4 consecutive trips (djnz iolsdr), tripping shutdown",
      "Battery voltage exceeded 19.2V (bavhif)",
      "AC mains returned without waiting 9 seconds"
    ),
    answer: 0,
    explain: "Each time OLOADP reads 0 in msec3, iolsdr decrements from 4. On the 4th consecutive trip, msec3 clears invctl and latches oloadf=1."
  },
  {
    id: "sc-overvolt",
    title: "Scenario 3: All 4 Indicators Blinking & Relays Locked Out",
    difficulty: "Intermediate",
    symptom: "AC Mains is checked, yet ACRLY refuses to energize, noacbf = 1, and all LEDs + buzzer blink every 250 ms.",
    setup: () => {
      resetSim();
      sim.inickf = true; sim.acPresent = true; sim.bavhif = true; sim.noacbf = true;
      sim.acrly = false; sim.aconf = false; sim.batonf = false; sim.chghsd = true; sim.invhsd = true;
      const ac = document.getElementById("toggle-ac"); const ol = document.getElementById("toggle-ol");
      const sl = document.getElementById("bat-slider");
      if (ac) ac.checked = true; if (ol) ol.checked = false; if (sl) sl.value = 19.6;
      updateBatteryFromSlider();
    },
    question: "Which condition triggered noacbf=1, and how does the firmware recover?",
    options: new Array(
      "Battery exceeded 19.2V (bvulr > 250 / bavhif=1); recovery requires a full MCU reset",
      "Cooling fan stalled for 35 seconds",
      "Battery dropped below 13.1V (baflof=1)"
    ),
    answer: 0,
    explain: "In msec2 (bvhisd), bvulr > 250 sets bavhif=1 and latches noacbf=1, permanently blocking both AC and battery paths until MCU reset."
  },
  {
    id: "sc-no-charge",
    title: "Scenario 4: On AC Mains at 13.4V, Why Isn't Bulk Charging Active?",
    difficulty: "Advanced",
    symptom: "AC Mains is connected (aconf=1, ACRLY=1) and battery is 13.4V, yet CHGHSD stays HIGH (charger OFF) and chingf = 0.",
    setup: () => {
      resetSim();
      sim.inickf = true; sim.acPresent = true; sim.acinpf = true; sim.acin2f = true;
      sim.acbatf = true; sim.aconf = true; sim.acrly = true; sim.chingf = false;
      sim.chghsd = true; sim.achled = true;
      const ac = document.getElementById("toggle-ac"); const ol = document.getElementById("toggle-ol");
      const sl = document.getElementById("bat-slider");
      if (ac) ac.checked = true; if (ol) ol.checked = false; if (sl) sl.value = 13.4;
      updateBatteryFromSlider();
    },
    question: "Why does the charger stay off at 13.4V when starting from float/idle?",
    options: new Array(
      "Hysteresis band: baflof only triggers bulk charging below 13.1V (<197), and bnfulf stops it above 13.8V (>205)",
      "Charging only works when ACINP is disconnected",
      "The 10-bit ADC cannot read between 13.0V and 14.0V"
    ),
    answer: 0,
    explain: "UPS612 uses a 13.1V-13.8V hysteresis window in msec2 so the charger doesn't chatter on and off at resting float voltage (~13.4V)."
  },
  {
    id: "sc-ac-return",
    title: "Scenario 5: AC Mains Just Returned, Why Is Inverter Still Running?",
    difficulty: "Intermediate",
    symptom: "AC Mains was just restored (ACINP = 0) and ACHLED blinks every 250 ms, yet ACRLY stays OFF and inverter keeps running.",
    setup: () => {
      resetSim();
      sim.inickf = true; sim.acPresent = true; sim.acinpf = true; sim.acin2f = true;
      sim.acdlyf = true; sim.acdlyr = 12; sim.acbatf = false; sim.aconf = false;
      sim.acrly = false; sim.batonf = true; sim.invctl = true; sim.bdsled = true;
      const ac = document.getElementById("toggle-ac"); const sl = document.getElementById("bat-slider");
      if (ac) ac.checked = true; if (sl) sl.value = 12.2;
      updateBatteryFromSlider();
    },
    question: "Why does the firmware delay switching ACRLY back to utility power when AC returns?",
    options: new Array(
      "HFi612_main.asm runs a ~9.2s qualification timer (acdlyf=1, acdlyr=37) to ensure returning utility voltage is stable",
      "The AC transfer relay stays open until battery reaches 14.1V",
      "Overload protection blocks AC transfers for 60 seconds"
    ),
    answer: 0,
    explain: "When AC returns after a blackout, ac_bat sets acdlyf=1 and blinks ACHLED while acdlyr counts down (~9.2s) before transferring."
  },
  {
    id: "sc-bat-end",
    title: "Scenario 6: Battery at 10.1V — Buzzer Beeping Every 500ms & OVRLED ON",
    difficulty: "Intermediate",
    symptom: "During an outage, battery drops to 10.1V. BDSLED blinks every 250ms, BUZZER beeps every 500ms, and OVRLED turns ON.",
    setup: () => {
      resetSim();
      sim.inickf = true; sim.acPresent = false; sim.acinpf = false; sim.acin2f = false;
      sim.batonf = true; sim.invctl = true; sim.balowf = true; sim.baendf = true; sim.bavlof = false;
      const ac = document.getElementById("toggle-ac"); const sl = document.getElementById("bat-slider");
      if (ac) ac.checked = false; if (sl) sl.value = 10.1;
      updateBatteryFromSlider();
    },
    question: "What does baendf = 1 (< 10.3V) trigger in msec2 and msec5?",
    options: new Array(
      "Starts a ~128s countdown (blowtr via hsecf) before cutting off the inverter, while sounding a 500ms pre-cutoff alarm",
      "Immediately turns on the AC charging relay without utility power",
      "Increases inverter frequency to 60 Hz"
    ),
    answer: 0,
    explain: "Below 10.3V (bvulr < 162), baendf=1 warns the user while blowtr counts 256 half-seconds (~128s) before shutting down."
  },
  {
    id: "sc-bat-very-low",
    title: "Scenario 7: Sudden Battery Collapse to 7.6V — Instant Cutoff",
    difficulty: "Beginner",
    symptom: "Battery sags to 7.6V under heavy load. There is no 128s grace period—the inverter shuts off immediately (invctl=0, INVHSD=1).",
    setup: () => {
      resetSim();
      sim.inickf = true; sim.acPresent = false; sim.acinpf = false; sim.acin2f = false;
      sim.batonf = true; sim.invctl = false; sim.invhsd = true;
      sim.balowf = true; sim.baendf = true; sim.bavlof = true;
      const ac = document.getElementById("toggle-ac"); const sl = document.getElementById("bat-slider");
      if (ac) ac.checked = false; if (sl) sl.value = 7.6;
      updateBatteryFromSlider();
    },
    question: "Which flag bypasses the 128s timer and forces an immediate shutdown in msec2?",
    options: new Array(
      "bavlof = 1 (Battery Very Low Flag, bvulr < 125 / < 8.0V) executes an immediate shutdown in msec2",
      "baflof = 1 (Battery Float Flag)",
      "qpolf = 1 (50 Hz Polarity Flag)"
    ),
    answer: 0,
    explain: "In msec2 (bvlosd), bavlof=1 (<8.0V) immediately sets invhsd=1, turns off Q0/Q1, and clears invctl."
  },
  {
    id: "sc-fan-runon",
    title: "Scenario 8: Battery Full & Idle, Why Is Cooling Fan Still Running?",
    difficulty: "Beginner",
    symptom: "Battery reached >13.8V (bnfulf=1), bulk charging stopped (chingf=0, CHGHSD=1), yet Cooling Fan (PD4/P1.2) remains ON.",
    setup: () => {
      resetSim();
      sim.inickf = true; sim.acPresent = true; sim.acinpf = true; sim.acin2f = true;
      sim.acbatf = true; sim.aconf = true; sim.acrly = true; sim.chingf = false;
      sim.chghsd = true; sim.fanf = false; sim.fan = true; sim.fandlr = 25; sim.achled = true;
      const ac = document.getElementById("toggle-ac"); const sl = document.getElementById("bat-slider");
      if (ac) ac.checked = true; if (sl) sl.value = 13.9;
      updateBatteryFromSlider();
    },
    question: "How does HFi612_msec2.asm control the cooling fan after charging or inverter stops?",
    options: new Array(
      "fandlr (Fan Delay Reg = 35) keeps the fan running for 35 seconds after fanf clears to dissipate residual heat",
      "PD4 is shorted to +5V permanently",
      "Fan only turns off below 10.3V"
    ),
    answer: 0,
    explain: "Once fanf=0, fandlr decrements once per second (secf) for 35 seconds before turning the cooling fan off."
  }
);

function renderScenarios() {
  const listEl = document.getElementById("scenario-list");
  if (!listEl) return;
  listEl.innerHTML = "";

  SCENARIOS_DATA.forEach(sc => {
    const card = document.createElement("div");
    card.className = "gloss-item";

    const h3 = document.createElement("h3");
    h3.textContent = `${sc.title} [${sc.difficulty}]`;
    card.appendChild(h3);

    const p = document.createElement("p");
    p.textContent = sc.symptom;
    card.appendChild(p);
    const btn = document.createElement("button");
    btn.className = "btn-primary";
    btn.textContent = "Load Fault into Simulator";
    btn.addEventListener("click", () => launchScenario(sc));
    card.appendChild(btn);

    listEl.appendChild(card);
  });
}

function launchScenario(sc) {
  sim.running = false;
  const playBtn = document.getElementById("btn-play");
  if (playBtn) playBtn.textContent = "Resume";

  sc.setup();
  renderSim();

  const box = document.getElementById("active-challenge-box");
  const titleEl = document.getElementById("chal-title");
  const sympEl = document.getElementById("chal-symptom");
  const optsEl = document.getElementById("chal-options");
  const fbEl = document.getElementById("chal-feedback");
  if (!box) return;

  box.classList.remove("hidden");
  fbEl.classList.add("hidden");
  titleEl.textContent = sc.title;
  sympEl.textContent = "Symptom: " + sc.symptom + " — Question: " + sc.question;

  optsEl.innerHTML = "";
  sc.options.forEach((optText, idx) => {
    const btn = document.createElement("button");
    btn.className = "opt-btn";
    btn.textContent = optText;
    btn.addEventListener("click", () => {
      optsEl.querySelectorAll(".opt-btn").forEach(b => b.disabled = true);
      if (idx === sc.answer) btn.classList.add("correct");
      else {
        btn.classList.add("wrong");
        optsEl.querySelectorAll(".opt-btn")[sc.answer].classList.add("correct");
      }
      fbEl.textContent = sc.explain;
      fbEl.classList.remove("hidden");
    });
    optsEl.appendChild(btn);
  });

  const jumpBtn = document.getElementById("btn-jump-sim");
  if (jumpBtn) {
    jumpBtn.onclick = () => {
      sim.running = false;
      if (playBtn) playBtn.textContent = "Resume";
      sc.setup();
      renderSim();

      document.querySelectorAll(".tab-btn, .tab-panel").forEach(el => el.classList.remove("active"));
      const simTabBtn = document.querySelector('.tab-btn[data-tab="simulator"]');
      const simPanel = document.getElementById("tab-simulator");
      if (simTabBtn) simTabBtn.classList.add("active");
      if (simPanel) simPanel.classList.add("active");
    };
  }
}

// ============================================================================
// 8. AUTO-BIND ALL REFERENCE SEARCH BOXES & EVENT LISTENERS
// ============================================================================
(function initAllReferenceBoxes() {
  const refInputs = document.querySelectorAll(
    'input[placeholder*="8051"], input[placeholder*="C "], input[placeholder*="C++"], #ref-search'
  );
  refInputs.forEach(input => {
    const ph = (input.placeholder || "").toLowerCase();
    const lang = ph.includes("c++") ? "cpp" : ph.includes("8051") ? "asm" : "c";
    let container = input.parentElement.querySelector(`.ref-cards-${lang}`);
    if (!container) {
      container = document.createElement("div");
      container.className = `glossary-grid ref-cards-${lang}`;
      container.style.marginTop = "1rem";
      input.parentElement.appendChild(container);
    }
    const drawCards = (filterText = "") => {
      const q = filterText.toLowerCase().trim();
      container.innerHTML = "";
      const list = (REFERENCE_DATA[lang] || new Array()).filter(item =>
        !q ||
        item.name.toLowerCase().includes(q) ||
        item.cat.toLowerCase().includes(q) ||
        item.desc.toLowerCase().includes(q) ||
        item.ex.toLowerCase().includes(q)
      );
      list.forEach(item => {
        const card = document.createElement("div");
        card.className = "gloss-item";
        const h3 = document.createElement("h3");
        h3.textContent = `${item.name}  [${item.cat}]`;
        card.appendChild(h3);
        const p = document.createElement("p");
        p.textContent = item.desc;
        card.appendChild(p);
        const pre = document.createElement("pre");
        pre.className = "gloss-code";
        pre.textContent = item.ex;
        card.appendChild(pre);
        container.appendChild(card);
      });
    };
    drawCards("");
    input.addEventListener("input", e => drawCards(e.target.value));
  });
})();

document.querySelectorAll(".tab-btn").forEach(btn => {
  btn.addEventListener("click", () => {
    document.querySelectorAll(".tab-btn, .tab-panel").forEach(el => el.classList.remove("active"));
    btn.classList.add("active");
    const target = document.getElementById("tab-" + btn.dataset.tab);
    if (target) target.classList.add("active");
  });
});

document.querySelectorAll(".lang-btn").forEach(btn => {
  btn.addEventListener("click", () => {
    document.querySelectorAll(".lang-btn").forEach(b => b.classList.remove("active"));
    btn.classList.add("active");
    sim.lang = btn.dataset.lang;
    renderSim();
  });
});

document.querySelectorAll(".ref-lang-btn").forEach(btn => {
  btn.addEventListener("click", () => {
    document.querySelectorAll(".ref-lang-btn").forEach(b => b.classList.remove("active"));
    btn.classList.add("active");
    activeRefLang = btn.dataset.ref;
    const searchEl = document.getElementById("ref-search");
    renderReference(searchEl ? searchEl.value : "");
  });
});

document.querySelectorAll(".pin-cat-btn").forEach(btn => {
  btn.addEventListener("click", () => {
    document.querySelectorAll(".pin-cat-btn").forEach(b => b.classList.remove("active"));
    btn.classList.add("active");
    selectedPinCat = btn.dataset.cat;
    renderPinout();
  });
});

document.querySelectorAll(".btn-back-to-quiz").forEach(btn => {
  btn.addEventListener("click", () => {
    document.querySelectorAll("#ref-quiz-return-bar").forEach(bar => {
      bar.classList.add("hidden");
      bar.style.display = "none";
    });
    document.querySelectorAll(".tab-btn, .tab-panel").forEach(el => el.classList.remove("active"));
    const quizTabBtn = document.querySelector('.tab-btn[data-tab="quiz"]');
    const quizPanel = document.getElementById("tab-quiz");
    if (quizTabBtn) quizTabBtn.classList.add("active");
    if (quizPanel) quizPanel.classList.add("active");
  });
});

const batSlider = document.getElementById("bat-slider");
if (batSlider) batSlider.addEventListener("input", updateBatteryFromSlider);
document.querySelectorAll(".preset-btns .btn-xs").forEach(btn => {
  btn.addEventListener("click", () => {
    if (batSlider) batSlider.value = btn.dataset.v;
    updateBatteryFromSlider();
  });
});

const tAc = document.getElementById("toggle-ac");
if (tAc) tAc.addEventListener("change", e => sim.acPresent = e.target.checked);
const tOl = document.getElementById("toggle-ol");
if (tOl) tOl.addEventListener("change", e => sim.overload = e.target.checked);
const tFast = document.getElementById("toggle-fast");
if (tFast) tFast.addEventListener("change", e => sim.fastMode = e.target.checked);

const playBtn = document.getElementById("btn-play");
if (playBtn) {
  playBtn.addEventListener("click", e => {
    sim.running = !sim.running;
    e.target.textContent = sim.running ? "Pause" : "Resume";
  });
}
const stepBtn = document.getElementById("btn-step");
if (stepBtn) {
  stepBtn.addEventListener("click", () => {
    sim.running = false;
    if (playBtn) playBtn.textContent = "Resume";
    step1ms();
  });
}
const backBtn = document.getElementById("btn-back") || document.getElementById("btn-step-back");
if (backBtn) backBtn.addEventListener("click", stepBackward1ms);

const resetBtn = document.getElementById("btn-reset");
if (resetBtn) resetBtn.addEventListener("click", resetSim);

const clearUartBtn = document.getElementById("btn-clear-uart");
if (clearUartBtn) {
  clearUartBtn.addEventListener("click", () => {
    const el = document.getElementById("uart-console");
    if (el) el.textContent = "";
  });
}

const glossSearch = document.getElementById("glossary-search");
if (glossSearch) glossSearch.addEventListener("input", e => renderGlossary(e.target.value));
const refSearch = document.getElementById("ref-search");
if (refSearch) refSearch.addEventListener("input", e => renderReference(e.target.value));

const qTopic = document.getElementById("quiz-topic");
if (qTopic) qTopic.addEventListener("change", startQuiz);
const newQBtn = document.getElementById("btn-new-quiz");
if (newQBtn) newQBtn.addEventListener("click", startQuiz);
const prevQBtn = document.getElementById("btn-prev-q");
if (prevQBtn) prevQBtn.addEventListener("click", () => { if (qIdx > 0) { qIdx--; renderQuestion(); } });
const nextQBtn = document.getElementById("btn-next-q");
if (nextQBtn) nextQBtn.addEventListener("click", () => { qIdx++; renderQuestion(); });

document.addEventListener("keydown", function (e) {
  if (e.key === "Escape" && window.parent !== window) {
    window.parent.postMessage("closeApproModal", "*");
  }
});

// Boot
resetSim();
renderGlossary();
renderReference();
renderPinout();
renderScenarios();
startQuiz();
setInterval(() => { if (sim.running) step1ms(); }, 80);

