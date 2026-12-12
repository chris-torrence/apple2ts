* A2TS.INIT: a temporary init ($B7) in *:System:System.Setup, run at every boot after the drivers and before the
* Desk.Accs and the Finder (GS/OS Reference Appendix D).  Nothing to do unless /A2TS is on line -- the card shows it
* as SmartPort unit 3 from power-on.  Then each of /A2TS's system files that differs from the boot volume's is copied
* (a2tscopy.s), /A2TS is ejected, and if the driver was copied the IIgs restarts: drivers load only at a boot.  On an
* error nothing more is done and /A2TS stays on the desktop, so it shows.  Based on the FastSP card's FASTSP.INIT.
* Entered (File Type Note $B7) by JSL in full native mode, A = our user ID, D = our direct page, DBR undefined; RTL.

         MX    %00
START    PHB
         PHK
         PLB
         STA   USERID
         STZ   MODE           ; copy only what differs
         JSR   FINDFS
         BCS   DONE           ; no /A2TS: nothing to do
         JSR   ALLOC
         BCS   DONE
         JSR   COPYALL
         PHP
         JSR   FREE
         PLP
         BCS   DONE           ; an error: /A2TS stays
         JSR   EJECTFS
         LDA   DRVNEW
         BEQ   DONE
         JSR   RESTART        ; a new driver: the boot again (returns only if it failed)
DONE     PLB
         RTL

         PUT   a2tscopy.s
