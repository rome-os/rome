package cc.romeos.mobile.ui;

import android.graphics.Bitmap;
import android.os.ParcelFileDescriptor;

interface IPdf {
    int open(in ParcelFileDescriptor file);
    Bitmap page(int index, int maxEdge);
}
