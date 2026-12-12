* a2tscopy.s: THE COPY, shared by A2TS.INIT and A2TS.INSTALL.  /A2TS's system files to the boot volume's System
* folders:
*   A2TS.DRIVER ($BB, $0109) -> *:System:Drivers
*   A2TS.INIT   ($B7)        -> *:System:System.Setup
* MODE 0 (the init): a file is copied only when the boot volume's differs from /A2TS's, byte for byte (missing, a
* different length or a different byte).  MODE 1 (the installer): every file is copied.
* Based on the FastSP card's fspcopy.s.
* GS/OS class 1 calls inline (GS/OS Reference p.54): JSL $E100A8, the call number, the parameter block; A = 0 or the
* error, carry set on an error.  Entered in full native mode, DBR = our bank, D = our direct page.

GSOS     MAC
         JSL   $E100A8
         DA    ]1
         ADRL  ]2
         <<<

BUFMAX   =     $4000          ; the biggest file: 16K (each file is under 2K today)
PTRS     =     $00            ; direct page: /A2TS's copy of the file
PTRD     =     $04            ;   the boot volume's, to compare
HNDL     =     $08            ;   the Memory Manager's handle for both

* ALLOC: one handle for both buffers, locked and fixed, in bank-safe ordinary memory (Memory Manager NewHandle,
* tool $0902).  Carry set and A = the error if there is none.
ALLOC    PHA                  ; result space: the handle
         PHA
         PEA   0              ; the size, BUFMAX * 2
         PEA   BUFMAX*2
         LDA   USERID
         PHA
         PEA   $C018          ; locked, fixed, not across a bank, not special memory
         PEA   0              ; no location
         PEA   0
         LDX   #$0902
         JSL   $E10000
         STA   ERR
         PLA
         STA   HNDL
         PLA
         STA   HNDL+2
         LDA   ERR
         BCS   ALLOCX
         LDA   [HNDL]
         STA   PTRS
         LDY   #2
         LDA   [HNDL],Y
         STA   PTRS+2
         CLC
         LDA   PTRS
         ADC   #BUFMAX
         STA   PTRD
         LDA   PTRS+2
         ADC   #0
         STA   PTRD+2
         CLC
ALLOCX   RTS

* FREE: the handle back (DisposeHandle, tool $1002)
FREE     LDA   HNDL+2
         PHA
         LDA   HNDL
         PHA
         LDX   #$1002
         JSL   $E10000
         RTS

* FINDFS: /A2TS's device -- each device in slot 7 (DInfo), its volume (Volume) named A2TS.  Only slot 7's are
* asked: a Volume call on a 5.25" drive would spin it.  Carry clear and DCDEV set if it is on line.
FINDFS   LDA   #1
         STA   DINUM
FFLOOP   GSOS  $202C;DIPARM   ; DInfo: error $11 after the last device
         BCS   FFNONE
         LDA   DISLOT
         AND   #$0007
         CMP   #$0007
         BNE   FFNEXT
         GSOS  $2008;VOPARM   ; Volume: an empty unit answers $2F
         BCS   FFNEXT
         LDX   #0             ; the name, a leading separator skipped
         LDA   VONAME+4
         AND   #$00FF
         CMP   #':'
         BEQ   FFSEP
         CMP   #'/'
         BNE   FFNAME
FFSEP    INX
FFNAME   TXA
         CLC
         ADC   #4
         CMP   VONAME+2       ; the name's length: 4 after the separator
         BNE   FFNEXT
         LDY   #0
         SEP   #$20
FFCMP    LDA   VONAME+4,X
         CMP   #'a'
         BCC   FFUP
         CMP   #'z'+1
         BCS   FFUP
         AND   #$DF           ; upper case
FFUP     CMP   FSNAME,Y
         BNE   FFNO
         INX
         INY
         CPY   #4
         BNE   FFCMP
         REP   #$20
         LDA   DINUM
         STA   DCDEV
         CLC
         RTS
FFNO     REP   #$20
FFNEXT   INC   DINUM
         BRA   FFLOOP
FFNONE   SEC
         RTS
FSNAME   ASC   'A2TS'

* COPYALL: each file in FILES; carry set at the first error, A = the error and FILEAT the file.  DRVNEW = 1 if the
* driver was copied (it loads only at a boot).
COPYALL  STZ   DRVNEW
         LDX   #0
CALOOP   STX   FILEAT
         JSR   COPYONE
         BCS   CAEND
         LDX   FILEAT
         CPX   #FDRV-FILES
         BNE   CANEXT
         LDA   COPIED
         STA   DRVNEW
CANEXT   LDA   FILEAT
         CLC
         ADC   #FSIZE
         TAX
         CPX   #FEND-FILES
         BNE   CALOOP
         CLC
CAEND    RTS

* COPYONE: the file at FILEAT.  /A2TS's read whole into PTRS; in MODE 0 the boot volume's into PTRD and compared;
* then, if it is to be copied, the old one unlocked and destroyed, a new one created with the type and aux type, and
* written.  COPIED = 1 if it was.
COPYONE  STZ   COPIED
         LDA   FILES,X        ; /A2TS's
         STA   OPPATH
         LDA   FILES+2,X
         STA   OPPATH+2
         LDA   PTRS
         STA   RWBUF
         LDA   PTRS+2
         STA   RWBUF+2
         JSR   READALL
         BCC   C1HAVE
         RTS
C1HAVE   LDA   RWDONE         ; its length
         STA   LENS
         LDA   MODE
         BNE   C1COPY
         LDX   FILEAT         ; the boot volume's: any error (none there) means copy it
         LDA   FILES+4,X
         STA   OPPATH
         LDA   FILES+6,X
         STA   OPPATH+2
         LDA   PTRD
         STA   RWBUF
         LDA   PTRD+2
         STA   RWBUF+2
         JSR   READALL
         BCS   C1COPY
         LDA   RWDONE
         CMP   LENS
         BNE   C1COPY
         TAX                  ; the bytes, last to first
         BEQ   C1SAME
         SEP   #$20
         TXY
C1CMP    DEY
         LDA   [PTRS],Y
         CMP   [PTRD],Y
         BNE   C1DIFF
         CPY   #0
         BNE   C1CMP
         REP   #$20
C1SAME   CLC                  ; the same: nothing to do
         RTS
C1DIFF   REP   #$20
C1COPY   LDX   FILEAT         ; written under the folder's A2TS.NEW first: a failure never costs the working file
         LDA   FILES+12,X
         STA   DEPATH
         STA   CRPATH
         STA   OPPATH
         STA   CPFROM
         LDA   FILES+14,X
         STA   DEPATH+2
         STA   CRPATH+2
         STA   OPPATH+2
         STA   CPFROM+2
         LDA   FILES+8,X
         STA   CRTYPE
         STA   SATYPE
         LDA   FILES+10,X
         STA   SAAUX
         ORA   #$8000         ; inactive (File Type Notes $B7/$B9/$BB: bit 15, not loaded) until it is whole
         STA   CRAUX
         GSOS  $2002;DEPARM   ; Destroy: an A2TS.NEW left by an earlier failure (none is fine)
         GSOS  $2001;CRPARM   ; Create
         BCC   C1MADE
         RTS
C1MADE   LDA   #2             ; write
         STA   OPACC
         GSOS  $2010;OPPARM   ; Open
         BCC   *+5            ; (too far for a BCS)
         BRL   C1NEWX
         LDA   OPREF
         STA   RWREF
         STA   CLREF
         LDA   PTRS
         STA   RWBUF
         LDA   PTRS+2
         STA   RWBUF+2
         LDA   LENS
         STA   RWCNT
         GSOS  $2013;RWPARM   ; Write
         BCC   *+5            ; (too far for a BCS)
         BRL   C1WERR
         GSOS  $2014;CLPARM   ; Close: its error too (the last block goes to the disk)
         BCC   *+5            ; (too far for a BCS)
         BRL   C1NEWX
         LDA   CRPATH         ; whole: active, its real aux type
         STA   SAPATH
         LDA   CRPATH+2
         STA   SAPATH+2
         GSOS  $2005;SAPARM   ; SetFileInfo
         BCC   *+5            ; (too far for a BCS)
         BRL   C1NEWX
         LDX   FILEAT         ; whole: the old file unlocked and destroyed, A2TS.NEW renamed to it
         LDA   FILES+4,X
         STA   SIPATH
         STA   DEPATH
         STA   CPTO
         LDA   FILES+6,X
         STA   SIPATH+2
         STA   DEPATH+2
         STA   CPTO+2
         GSOS  $2005;SIPARM   ; SetFileInfo: destroy, rename, write, read
         GSOS  $2002;DEPARM   ; Destroy (none there is fine)
         GSOS  $2004;CPPARM   ; ChangePath
         BCC   *+5            ; (too far for a BCS)
         BRL   C1END
         LDA   #1
         STA   COPIED
         CLC
C1END    RTS
C1WERR   STA   ERR            ; closed after a failed write, the write's error kept
         GSOS  $2014;CLPARM
         LDA   ERR
C1NEWX   STA   ERR            ; A2TS.NEW destroyed: DEPATH still names it
         GSOS  $2002;DEPARM
         LDA   ERR
         SEC
         RTS

* READALL: the file at OPPATH read whole into RWBUF; RWDONE its length.  Carry set and A = the error; $4D (out of
* range) if it is over BUFMAX.
READALL  LDA   #1             ; read
         STA   OPACC
         GSOS  $2010;OPPARM   ; Open
         BCS   RAEND
         LDA   OPREF
         STA   RWREF
         STA   CLREF
         STA   EOREF
         GSOS  $2019;EOPARM   ; GetEOF
         BCS   RACLOSE
         LDA   EOEOF+2
         BNE   RABIG
         LDA   EOEOF
         CMP   #BUFMAX+1
         BCS   RABIG
         STA   RWCNT
         STZ   RWDONE
         TAX
         BEQ   RAOK           ; empty: nothing to read
         GSOS  $2012;RWPARM   ; Read
         BCS   RACLOSE
RAOK     GSOS  $2014;CLPARM   ; Close
RAEND    RTS
RABIG    LDA   #$4D
RACLOSE  STA   ERR
         GSOS  $2014;CLPARM
         LDA   ERR
         SEC
         RTS

* EJECTFS: /A2TS ejected (DControl EjectMedium): the card takes it off line until power-on
EJECTFS  GSOS  $202E;DCPARM
         RTS

* RESTART: the text screen says what was done and counts down 5 seconds,
* then OSShutdown restarts with no dialog (GS/OS Reference p.177).  Absolute long stores only: an init has no direct
* page of its own
RESTART  REP   #$30
         SEP   #$20
         LDAL  $00C029        ; NEWVIDEO: super hi-res off
         AND   #$7F
         STAL  $00C029
         STAL  $00C051        ; text
         STAL  $00C054        ; page 1
         STAL  $00C00C        ; 40 columns
         REP   #$20
         LDX   #$03FE         ; the text page in bank $E0, what is shown, cleared to spaces
         LDA   #$A0A0
RSCLR    STAL  $E00400,X
         DEX
         DEX
         BPL   RSCLR
         LDY   #RS1-RSTEXT
         LDX   #10*2
         JSR   RSPUT
         LDY   #RS2-RSTEXT
         LDX   #11*2
         JSR   RSPUT
         SEP   #$20
         LDA   #'5'           ; the count, 5 to 1, a second each
RSSEC    STA   RS3+2+14       ; 'Restarting in n'
         REP   #$20
         LDY   #RS3-RSTEXT
         LDX   #13*2
         JSR   RSPUT
         SEP   #$20
         LDY   #120           ; 60 frames: 120 changes of $C019's VBL bit (either way up, so either sense of it)
         LDAL  $00C019
         AND   #$80
         STA   RSVB
RSVBL    LDAL  $00C019
         AND   #$80
         CMP   RSVB
         BEQ   RSVBL
         STA   RSVB
         DEY
         BNE   RSVBL
         LDA   RS3+2+14
         DEC
         CMP   #'0'
         BNE   RSSEC
         REP   #$20
         GSOS  $2003;SDPARM
         RTS

* RSPUT: the string at RSTEXT+Y (a length word, then the characters) on line X/2, column 0
RSPUT    LDA   LINES,X
         TAX                  ; where on the screen, in bank $E0
         LDA   RSTEXT,Y       ; its length
         STA   RSLEFT
         SEP   #$20
RSCHR    LDA   RSTEXT+2,Y
         ORA   #$80
         STAL  $E00000,X
         INX
         INY
         DEC   RSLEFT
         BNE   RSCHR
         REP   #$20
         RTS

RSTEXT
RS1      STRL  'Installed the new Apple2TS driver and'
RS2      STRL  'its init.'
RS3      STRL  'Restarting in 5 seconds...'
RSLEFT   DA    0
RSVB     DA    0

* LINES: the text screen's 24 lines, where each starts
LINES    DA    $0400,$0480,$0500,$0580,$0600,$0680,$0700,$0780
         DA    $0428,$04A8,$0528,$05A8,$0628,$06A8,$0728,$07A8
         DA    $0450,$04D0,$0550,$05D0,$0650,$06D0,$0750,$07D0

* THE FILES: /A2TS's pathname, the boot volume's, the type, the aux type, the new copy's name in that folder
FILES
FDRV     ADRL  SDRV
         ADRL  DDRV
         DA    $00BB
         DA    $0109
         ADRL  NDRV
FSIZE    =     *-FILES
         ADRL  SINI
         ADRL  DINI
         DA    $00B7
         DA    $0000
         ADRL  NINI
FEND
SDRV     STRL  ':A2TS:A2TS.DRIVER'
DDRV     STRL  '*:System:Drivers:A2TS.DRIVER'
SINI     STRL  ':A2TS:A2TS.INIT'
DINI     STRL  '*:System:System.Setup:A2TS.INIT'
NDRV     STRL  '*:System:Drivers:A2TS.NEW'
NINI     STRL  '*:System:System.Setup:A2TS.NEW'

USERID   DA    0
MODE     DA    0              ; 0 the init, 1 the installer
ERR      DA    0
FILEAT   DA    0              ; FILES offset of the file being copied
COPIED   DA    0
DRVNEW   DA    0
LENS     DA    0

* The parameter blocks (GS/OS Reference ch.7)
DIPARM   DA    5              ; DInfo
DINUM    DA    0
         ADRL  DINAME
         DA    0              ; characteristics
         ADRL  0              ; total blocks
DISLOT   DA    0
DINAME   DA    36             ; a result buffer: its size, the length, the name
         DA    0
         DS    32
VOPARM   DA    2              ; Volume
         ADRL  DINAME+2       ; the device's name, as DInfo gave it
         ADRL  VONAME
VONAME   DA    36
         DA    0
         DS    32
OPPARM   DA    3              ; Open
OPREF    DA    0
OPPATH   ADRL  0
OPACC    DA    1
RWPARM   DA    4              ; Read, Write
RWREF    DA    0
RWBUF    ADRL  0
RWCNT    ADRL  0
RWDONE   ADRL  0
CLPARM   DA    1              ; Close
CLREF    DA    0
EOPARM   DA    2              ; GetEOF
EOREF    DA    0
EOEOF    ADRL  0
SIPARM   DA    2              ; SetFileInfo: the access only
SIPATH   ADRL  0
         DA    $00C3
DEPARM   DA    1              ; Destroy
DEPATH   ADRL  0
CRPARM   DA    5              ; Create
CRPATH   ADRL  0
         DA    $00C3          ; destroy, rename, write, read
CRTYPE   DA    0
CRAUX    ADRL  0
         DA    1              ; a standard file
DCPARM   DA    5              ; DControl
DCDEV    DA    0
         DA    2              ; EjectMedium
         ADRL  0              ; no list
         ADRL  0
         ADRL  0
SAPARM   DA    4              ; SetFileInfo: access, type, aux type
SAPATH   ADRL  0
         DA    $00C3
SATYPE   DA    0
SAAUX    ADRL  0
CPPARM   DA    2              ; ChangePath
CPFROM   ADRL  0
CPTO     ADRL  0
SDPARM   DA    1              ; OSShutdown
         DA    $0001          ; restart, no dialog
