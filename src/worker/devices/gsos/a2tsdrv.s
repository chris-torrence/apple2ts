* A2TS.DRIVER: a native GS/OS driver for Apple2TS's slot 7 hard drive card, file type $BB in System:Drivers.
* It takes slot 7 over from GS/OS's generated SmartPort driver, which drops to 8-bit mode and calls the card's
* SmartPort firmware once for every block.  This driver gives the card a whole request in one call: it writes the
* address of its parameter block to the card's registers, writes the command, and the emulator has moved every byte
* to or from the caller's buffer, in any bank, before the next instruction (harddrivenative.ts).
* Based on the FastSP card's native driver (github.com/a2pi/fastsp, FASTSP.DRIVER).
*
* GS/OS Device Driver Reference v5.0: the header and DIBs p.175-186, the call and its direct page p.193-194 and p.211,
* the calls p.213-254.  One DIB per SmartPort unit: 1 and 2 are hard drives 1 and 2, 3 is the card's built-in /A2TS
* volume (this driver, its installer and its init).  At Startup a DIB takes the unit number SmartPort gives that
* unit, so the device GS/OS booted from (its generated driver) is replaced by ours (p.215).  Empty units are installed
* too, off line, so an image mounted later shows up; a change is "disk switched" once, as GS/OS wants it (p.263).
*
* Entered by JSL in full native mode (p.193): A = the call, D = GS/OS's direct page, the caller's DBR (ours set here,
* put back at the end).  Out by RTL: A = 0, or an error with carry set.

         MX    %00

SET_DISKSW =   $01FC90        ; p.283: the device in deviceNum had its disk switched or went off line
SWAP_OUT =     $01FC34        ; p.273: the device's volumes off line, and one with no open files deleted

* GS/OS's direct page for a driver call (Fig 10-1, p.211)
deviceNum =    $00
callNum  =     $02
bufPtr   =     $04            ; and statusListPtr, controlListPtr
reqCnt   =     $08
xferCnt  =     $0C
blkNum   =     $10
blkSize  =     $14
code     =     $16            ; statusCode, controlCode
dibPtr   =     $20

* The DIB (Fig 8-4, p.179): the fields Startup and Status fill in, and ours after it
DIBCHAR  =     $08            ; characteristics: $0004 removable
DIBBLKS  =     $0A
DIBSLOT  =     $2E
DIBUNIT  =     $30
DIBCARD  =     $40            ; ours: the SmartPort unit, 1-3

* The card's registers, slot 7 ($C0F0-$C0F7, harddrivenative.ts)
PBLO     =     $C0F0          ; the parameter block's 24-bit address
PBMID    =     $C0F1
PBBANK   =     $C0F2
CMDREG   =     $C0F3          ; write: the command, done at once; read: its result
IDREG    =     $C0F4          ; read: 'A' '2', a card that speaks this protocol
INFO     =     1
READCMD  =     2
WRITECMD =     3
EJECTCMD =     4
* THE DRIVER'S VERSION: raise it with every change.  The volume builder puts it in block 0 of /A2TS and the card
* shows it at $C0F6/$C0F7; the DIBs carry it too.
DRVVER   =     $1001

* The header (p.177): the first DIB, the devices, no configuration lists
HDR      DA    DIB1-HDR
         DA    3              ; units 1-3
         DA    0,0,0

* A DIB (p.179-186): link, entry, characteristics (block, read, write, removable; speed group fast), the blocks and
* the slot and unit (Startup's), the name, version, a hard disk, no links (not partitioned), and the SmartPort unit
DIBM     MAC
         ADRL  ]1
         ADRL  ENTRY
         DA    $01E4          ; $0004 removable (polled by GS/OS); $0008 is FORMAT, which we do not do
         ADRL  0
         DFB   5
         ASC   'A2TS'
         DFB   ]2
         DS    26
         DA    0
         DA    0
         DA    DRVVER
         DA    $0013
         DA    0
         DA    0
         ADRL  0
         DA    0
         DA    ]3
         <<<

DIB1     DIBM  DIB2;$31;1
DIB2     DIBM  DIB3;$32;2
DIB3     DIBM  0;$33;3

ENTRY    PHB
         PHK
         PLB
         AND   #$00FF
         CMP   #9
         BCS   NOCALL
         ASL
         TAX
         JSR   (CALLS,X)
EXIT     PLB
         CMP   #1             ; carry set if A is an error
         RTL
NOCALL   LDA   #$20           ; invalid request
         BRA   EXIT
CALLS    DA    STARTUP,OPEN,READ,WRITE,CLOSE,STATUS,CONTROL,FLUSH,SHUTDOWN

* STARTUP (p.213): the card must be Apple2TS's in slot 7.  The DIB gets the unit's blocks, the slot as the generated
* driver has it (card or port, from SLTROMSEL, p.183) and the SmartPort unit (p.184).  An error: this device is not
* installed.
STARTUP  LDY   #DIBCARD       ; this DIB's SmartPort unit, for INFO
         LDA   [dibPtr],Y
         STA   PBUNIT
         SEP   #$20
         LDAL  $C701          ; a ProDOS block device in slot 7 (p.296): $20 $00 $03
         CMP   #$20
         BNE   NOCARD
         LDAL  $C703
         BNE   NOCARD
         LDAL  $C705
         CMP   #$03
         BNE   NOCARD
         LDAL  IDREG          ; and it speaks this protocol
         CMP   #'A'
         BNE   NOCARD
         LDAL  IDREG+1
         CMP   #'2'
         BNE   NOCARD
         REP   #$20
         JSR   ASKCARD
         BCS   SUEND
         LDY   #DIBBLKS
         LDA   PBBLKS
         STA   [dibPtr],Y
         INY
         INY
         LDA   PBBLKS+2
         STA   [dibPtr],Y
         SEP   #$20
         LDAL  $C02D          ; SLTROMSEL: bit 7 = slot 7 is the card's
         REP   #$20
         AND   #$0080
         BEQ   SUPORT
         LDA   #$0008
SUPORT   ORA   #$0007
         LDY   #DIBSLOT
         STA   [dibPtr],Y
         LDY   #DIBCARD
         LDA   [dibPtr],Y
         LDY   #DIBUNIT
         STA   [dibPtr],Y
         LDA   PBFLAGS        ; the boot unit (INFO's 8): not removable, never ejected or polled
         AND   #$0008
         BEQ   SUREMOV
         LDY   #DIBCHAR
         LDA   [dibPtr],Y
         AND   #$FFFB
         STA   [dibPtr],Y
SUREMOV  INC   STARTED
         LDA   #0
SUEND    RTS
NOCARD   REP   #$20
         LDA   #$10           ; device not found
         RTS

* SHUTDOWN (p.254): every DIB shares this code, so all but the last one shut down answer an I/O error -- the segment
* stays until the last
SHUTDOWN DEC   STARTED
         BEQ   OPEN
         LDA   #$27
         RTS

* OPEN, CLOSE: nothing for a block device (p.218, p.228)
OPEN
CLOSE    LDA   #0
         RTS

* FLUSH: block devices answer invalid request (p.252)
FLUSH    LDA   #$20
         RTS

BADCOUNT LDA   #$2C           ; not whole blocks
         RTS
BADBLOCK LDA   #$2D
         RTS

* READ, WRITE (p.219-226): whole blocks of 512 from blkNum, the whole request in one card call.  The card checks the
* request before it moves a byte, so transferCount is all of it or none: $2F an empty unit, $2D past the end, $2B
* read only.
READ     LDA   #READCMD
         BRA   RW
WRITE    LDA   #WRITECMD
RW       STA   CMD
         LDA   blkSize
         CMP   #512
         BNE   BADCOUNT
         LDA   reqCnt
         AND   #$01FF
         BNE   BADCOUNT
         LDA   reqCnt+2       ; 16 MB or more in one call: not a real request
         CMP   #$0100
         BCS   BADBLOCK
         ORA   reqCnt
         BEQ   RWDONE         ; nothing asked
         LDY   #DIBCARD
         LDA   [dibPtr],Y
         STA   PBUNIT
         LDA   bufPtr
         STA   PBBUF
         LDA   bufPtr+2
         STA   PBBUF+2
         LDA   blkNum
         STA   PBBLK
         LDA   blkNum+2
         STA   PBBLK+2
         LDA   reqCnt
         STA   PBCNT
         LDA   reqCnt+2
         STA   PBCNT+2
         LDA   CMD
         JSR   CALLCARD
         BNE   RWERR
         LDA   reqCnt         ; done: all of it
         STA   xferCnt
         LDA   reqCnt+2
         STA   xferCnt+2
RWDONE   LDA   #0
RWERR    RTS

* STATUS (p.229-239): the device's status and blocks, no configuration, wait mode only, no format options and no
* partition map
STATUS   LDA   code
         BEQ   DEVSTAT
         CMP   #1
         BEQ   GETCFG
         CMP   #2
         BEQ   GETWAIT
         CMP   #5
         BCC   NOLIST         ; 3, 4: nothing to return
         LDA   #$21           ; invalid status code
         RTS
NOLIST   LDA   #0
         RTS
GETCFG   LDA   reqCnt+2
         BNE   ZEROWORD
         LDA   reqCnt
         CMP   #2
         BCC   BADLIST
ZEROWORD LDA   #0             ; GetConfigParameters: a list of length 0; GetWaitStatus: wait mode
         STA   [bufPtr]
         LDA   #2
         STA   xferCnt
         LDA   #0
         RTS
GETWAIT  LDA   reqCnt+2
         BNE   BADLIST
         LDA   reqCnt
         CMP   #2
         BEQ   ZEROWORD
BADLIST  LDA   #$22           ; invalid parameter list
         RTS
* GetDeviceStatus (p.231-233): on line $10, write protected $04, switched $01 -- a switch or an empty unit is told to
* GS/OS by SET_DISKSW or SWAP_OUT, never as an error; the DIB's block count follows the image
DEVSTAT  LDA   reqCnt+2
         BNE   DSOK
         LDA   reqCnt
         CMP   #2
         BCC   BADLIST
DSOK     LDY   #DIBCARD
         LDA   [dibPtr],Y
         STA   PBUNIT
         JSR   ASKCARD
         BCS   DSEND
         LDA   PBFLAGS
         AND   #$0007
         ASL
         TAX
         LDA   STATBITS,X
         STA   STAT
         AND   #$0011
         CMP   #$0010         ; on line and not switched: nothing to tell
         BEQ   DSBLKS
         LDA   PBFLAGS
         AND   #$0001
         BNE   DSSW           ; an image in it: switched
         LDA   deviceNum      ; empty: its volume leaves GS/OS
         JSL   SWAP_OUT
         BRA   DSBLKS
DSSW     PEI   callNum        ; TN GS/OS #7: SET_DISKSW wants callNum = Driver_Read ($0002); deviceNum is already ours
         LDA   #$0002
         STA   callNum
         JSL   SET_DISKSW
         PLA
         STA   callNum
DSBLKS   LDY   #DIBBLKS
         LDA   PBBLKS
         STA   [dibPtr],Y
         INY
         INY
         LDA   PBBLKS+2
         STA   [dibPtr],Y
         LDA   STAT
         STA   [bufPtr]
         LDA   #2
         STA   xferCnt
         LDA   reqCnt+2
         BNE   DSSIX
         LDA   reqCnt
         CMP   #6
         BCC   DSDONE
DSSIX    LDY   #2
         LDA   PBBLKS
         STA   [bufPtr],Y
         LDY   #4
         LDA   PBBLKS+2
         STA   [bufPtr],Y
         LDA   #6
         STA   xferCnt
DSDONE   LDA   #0
DSEND    RTS
* the card's flags (present 1, read only 2, switched 4) as GS/OS's status bits
STATBITS DA    $0000,$0010,$0004,$0014,$0001,$0011,$0005,$0015

* CONTROL (p.240-250): nothing to do for any standard control code but EjectMedium; SetConfigParameters takes only
* our empty list and SetWaitStatus only wait mode
CONTROL  LDA   code
         CMP   #2
         BEQ   EJECT
         CMP   #3
         BEQ   ZEROLIST
         CMP   #4
         BEQ   ZEROLIST
         CMP   #10
         BCC   CTLOK
         LDA   #$21           ; invalid control code
         RTS
ZEROLIST LDA   [bufPtr]
         BEQ   CTLOK
         LDA   #$22           ; invalid parameter list
         RTS
CTLOK    LDA   #0
         RTS

* EJECT (EjectMedium, p.243): a removable unit only.  The card takes the unit off line until a new image goes in
* (the image itself stays mounted in Apple2TS) and refuses the boot unit ($20).
EJECT    LDY   #DIBCHAR
         LDA   [dibPtr],Y
         AND   #$0004
         BNE   EJSEND
         LDA   #$20           ; not removable: never sent
         RTS
EJSEND   LDY   #DIBCARD
         LDA   [dibPtr],Y
         STA   PBUNIT
         LDA   #EJECTCMD
         JSR   CALLCARD
         BNE   EJDONE         ; $20 the boot unit
         LDA   deviceNum      ; ejected: its volume leaves GS/OS, not greyed and asked for
         JSL   SWAP_OUT
         LDA   #0
EJDONE   RTS

* ASKCARD: the card's INFO for PBUNIT -- PBFLAGS, PBBLKS.  Carry set and A = the error if it fails.
ASKCARD  LDA   #INFO
         JSR   CALLCARD
         BNE   ASKERR
         CLC
         RTS
ASKERR   SEC
         RTS

* CALLCARD: command A with the parameter block, done before the next instruction.  A = the card's result (0 or a
* GS/OS error), Z set on 0.  Interrupts off so no other code reaches the card between the address and the command.
CALLCARD PHP
         SEI
         STA   CMD
         LDA   #PB            ; 16 bits: relocated by the loader with the rest of the code
         STA   PBADDR
         SEP   #$20
         LDA   PBADDR
         STAL  PBLO
         LDA   PBADDR+1
         STAL  PBMID
         PHK
         PLA
         STAL  PBBANK
         LDA   CMD
         STAL  CMDREG
         LDAL  CMDREG
         STA   RESULT
         REP   #$20
         PLP
         LDA   RESULT
         AND   #$00FF
         RTS

* THE PARAMETER BLOCK (harddrivenative.ts): in, the unit, the buffer, the block, the bytes; out (INFO), the flags
* (present 1, read only 2, switched 4, the boot unit 8) and the blocks.  The code fills it with 16-bit stores in
* field order, so each store's spare high byte is overwritten by the next field's.
PB
PBUNIT   DS    1              ; +0 SmartPort unit
PBBUF    DS    3              ; +1 buffer, 24 bits
PBBLK    DS    4              ; +4 block
PBCNT    DS    4              ; +8 bytes
PBFLAGS  DS    2              ; +12 flags (one byte; the card clears +13)
PBBLKS   DS    4              ; +14 blocks
         DS    2              ; room for a 16-bit store's high byte

CMD      DA    0
PBADDR   DA    0              ; PB's address in our bank
RESULT   DA    0
STAT     DA    0
STARTED  DA    0              ; devices started, for Shutdown
