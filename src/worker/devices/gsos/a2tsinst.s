* A2TS.INSTALL: an application ($B3) on /A2TS, run once from the Finder.  It copies the driver and the init
* (a2tscopy.s, MODE 1) and restarts the IIgs; from then on A2TS.INIT keeps them up to date at each boot.  On an error
* the text screen says which file and the GS/OS error, a key goes back to the Finder.  Based on the FastSP card's
* FASTSP.INSTALL.
* Entered (GS/OS Reference ch.2) in full native mode, A = our user ID, D = our direct page; QuitGS to leave.

         MX    %00
START    PHB
         PHK
         PLB
         STA   USERID
         LDA   #$FFFF         ; no file yet
         STA   FILEAT
         LDA   #1             ; every file
         STA   MODE
         JSR   ALLOC
         BCS   FAIL
         JSR   COPYALL
         STA   ERR
         PHP
         JSR   FREE
         PLP
         BCS   SHOWERR
         LDA   #$FFFF
         STA   FILEAT
         JSR   RESTART        ; returns only if it failed
FAIL     STA   ERR

* SHOWERR: the text screen, 40 columns, cleared; the error; a key; back to the Finder
SHOWERR  SEP   #$20
         LDAL  $00C029        ; NEWVIDEO: super hi-res off
         AND   #$7F
         STAL  $00C029
         STAL  $00C051        ; text
         STAL  $00C054        ; page 1
         STAL  $00C00C        ; 40 columns
         REP   #$20
         LDA   #$00E0         ; the text page in bank $E0, what is shown
         STA   $0E
         LDX   #0
SECLR    LDA   LINES,X
         STA   $0C
         LDY   #0
         LDA   #$A0A0         ; spaces
SECLR2   STA   [$0C],Y
         INY
         INY
         CPY   #40
         BNE   SECLR2
         INX
         INX
         CPX   #48
         BNE   SECLR
         LDX   #10*2
         LDA   #MSG1
         JSR   PUTSTR
         JSR   ERRLINE
         LDX   #12*2
         LDA   #LINEBUF
         JSR   PUTSTR
         LDX   #14*2
         LDA   #MSG3
         JSR   PUTSTR
         SEP   #$20
         STAL  $00C010        ; any key
SEKEY    LDAL  $00C000
         BPL   SEKEY
         STAL  $00C010
         LDAL  $00C029        ; super hi-res again for the Finder
         ORA   #$80
         STAL  $00C029
         REP   #$20
         GSOS  $2029;QUPARM   ; QuitGS: back to the Finder
         PLB
         RTL

* PUTSTR: the string at A (in our bank: a length word, then the characters) on line X/2
PUTSTR   STA   $10
         PHK
         PHK
         PLA
         AND   #$00FF
         STA   $12
         LDA   LINES,X
         STA   $0C
         LDA   [$10]
         TAX                  ; its length
         BEQ   PSEND
         LDY   #0
         SEP   #$20
PSLOOP   INY
         INY
         LDA   [$10],Y        ; the character at Y-2
         DEY
         DEY
         ORA   #$80
         STA   [$0C],Y
         INY
         DEX
         BNE   PSLOOP
         REP   #$20
PSEND    RTS

* ERRLINE: LINEBUF = 'GS/OS error $xxxx' and the file's name (/A2TS's, without ':A2TS:')
ERRLINE  SEP   #$20
         LDX   #0
ELHEAD   LDA   ELTEXT,X
         STA   LINEBUF+2,X
         INX
         CPX   #ELTEND-ELTEXT
         BNE   ELHEAD
         LDA   ERR+1
         JSR   HEXBYTE
         LDA   ERR
         JSR   HEXBYTE
         REP   #$20
         LDA   FILEAT
         CMP   #$FFFF
         BEQ   ELDONE
         TAY
         LDA   FILES,Y        ; its /A2TS pathname
         STA   $10
         LDA   FILES+2,Y
         STA   $12
         LDA   [$10]
         SEC
         SBC   #6             ; ':A2TS:'
         STA   ELLEFT
         LDY   #2+6
         SEP   #$20
         LDA   #' '
         STA   LINEBUF+2,X
         INX
ELNAME   LDA   [$10],Y
         STA   LINEBUF+2,X
         INX
         INY
         DEC   ELLEFT
         BNE   ELNAME
         REP   #$20
ELDONE   STX   LINEBUF
         RTS
         MX    %10
HEXBYTE  PHA                  ; A (8 bits) as two hex digits at LINEBUF+2,X
         LSR
         LSR
         LSR
         LSR
         JSR   HEXDIG
         PLA
         AND   #$0F
HEXDIG   CMP   #10
         BCC   HDNUM
         ADC   #'A'-10-1      ; carry is set
         BRA   HDPUT
HDNUM    ADC   #'0'
HDPUT    STA   LINEBUF+2,X
         INX
         RTS
         MX    %00
ELLEFT   DA    0
ELTEXT   ASC   'GS/OS error $'
ELTEND
LINEBUF  DA    0
         DS    40

MSG1     STRL  'A2TS driver install failed'
MSG3     STRL  'Press a key'
QUPARM   DA    2              ; QuitGS: back to the program that launched us
         ADRL  0
         DA    0

         PUT   a2tscopy.s
